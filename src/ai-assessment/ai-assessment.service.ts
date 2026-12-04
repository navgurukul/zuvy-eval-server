import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { studentLevelRelation } from 'src/db/schema/studentLevel';
import { levels } from 'src/db/schema/level';
import { resolveLevelBand } from 'src/level/level-band.util';
import {
  aiAssessment,
  madeByEarlierFlow,
} from 'src/db/schema/ai-assessment';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import { ScoreSubmitDto } from './dto/create-ai-assessment.dto';
import { eq, and, or, asc, desc, inArray, sql } from 'drizzle-orm';
import { aiAssessmentQuestions } from './ai-assessment.questions.schema';
import { orderForStudent } from './student-question-order.util';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import { DRIZZLE_DB } from 'src/db/constant';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { scoreSubmission, submissionsClosed } from './submit-score.util';

@Injectable()
export class AiAssessmentService {
  private readonly logger = new Logger(AiAssessmentService.name);
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase) {}

  /**
   * Scores a student's submission and records it, once.
   *
   * Every rule below closes a way the old version could be gamed or broken,
   * without changing the request or the response:
   * - the student must be assigned to the assessment;
   * - the score is over the student's whole set (see scoreSubmission), not
   *   just the questions the client chose to send;
   * - a second submission returns the result already recorded instead of
   *   scoring again, adding answers and assigning a second level;
   * - after the end time, plus a short grace, submissions are closed.
   *
   * The student's row is locked for the length of the transaction, so two
   * submissions sent at once are taken one after the other: the second finds
   * the first already recorded and gets its result.
   */
  async submitAndScore(studentId: number, dto: ScoreSubmitDto) {
    if (
      studentId === undefined ||
      studentId === null ||
      String(studentId).trim() === ''
    ) {
      throw new UnauthorizedException();
    }
    const assessmentId = Number(dto?.assessmentId);
    if (!Number.isInteger(assessmentId) || assessmentId <= 0) {
      throw new BadRequestException('assessmentId must be a positive integer');
    }
    if (!Array.isArray(dto?.questions)) {
      throw new BadRequestException('questions must be an array');
    }

    const outcome = await this.db.transaction(async (tx) => {
      const [assessmentRow] = await tx
        .select({
          status: aiAssessment.status,
          startDatetime: aiAssessment.startDatetime,
          endDatetime: aiAssessment.endDatetime,
          bootcampId: aiAssessment.bootcampId,
        })
        .from(aiAssessment)
        // An assessment of the redesign is submitted through its own route,
        // which holds the attempt to its time limit and proctoring.
        .where(and(eq(aiAssessment.id, assessmentId), madeByEarlierFlow()))
        .limit(1);

      if (
        !assessmentRow ||
        !this.isAssessmentAvailable(
          assessmentRow.status,
          assessmentRow.startDatetime,
        )
      ) {
        throw new BadRequestException('Assessment is not yet available');
      }

      const [assignment] = await tx
        .select({
          id: studentAssessment.id,
          status: studentAssessment.status,
          questionSetId: studentAssessment.questionSetId,
        })
        .from(studentAssessment)
        .where(
          and(
            eq(studentAssessment.studentId, studentId),
            eq(studentAssessment.aiAssessmentId, assessmentId),
          ),
        )
        .limit(1)
        .for('update');

      if (!assignment) {
        throw new ForbiddenException('You are not assigned to this assessment.');
      }
      // Checked before the end time, so a retry of a submission that was in
      // time still gets its result after the end.
      if (assignment.status === 1) {
        return { alreadySubmitted: true as const };
      }
      if (submissionsClosed(assessmentRow.endDatetime)) {
        throw new BadRequestException(
          'This assessment has ended, so it can no longer be submitted.',
        );
      }
      if (!assignment.questionSetId) {
        throw new BadRequestException(
          'No question set has been assigned to you for this assessment yet.',
        );
      }

      // 1. The student's set, with each question's correct option
      const setQuestions = await tx
        .select({
          questionId: aiAssessmentQuestions.questionId,
          correctOption: zuvyQuestions.correctOption,
        })
        .from(aiAssessmentQuestions)
        .innerJoin(
          zuvyQuestions,
          eq(zuvyQuestions.id, aiAssessmentQuestions.questionId),
        )
        .where(eq(aiAssessmentQuestions.questionSetId, assignment.questionSetId))
        .orderBy(asc(aiAssessmentQuestions.position));

      if (setQuestions.length === 0) {
        throw new BadRequestException('Your question set has no questions.');
      }

      // 2. Score against the set
      const scored = scoreSubmission(setQuestions, dto.questions);
      if (scored.ignoredQuestionIds.length > 0) {
        this.logger.warn(
          `[submit-score] student=${studentId} assessment=${assessmentId}: ignored ` +
            `${scored.ignoredQuestionIds.length} submitted question(s) not in their set`,
        );
      }

      // 3. Save an answer for every question in the set
      const answeredAt = new Date().toISOString();
      await tx.insert(studentAnswers).values(
        scored.questions.map((detail) => ({
          studentId,
          aiAssessmentId: assessmentId,
          questionId: detail.questionId,
          selectedOption: detail.selectedOption,
          isCorrect: detail.isCorrect ? 1 : 0,
          answeredAt,
        })),
      );

      // 4. Mark the assessment completed for this student
      await tx
        .update(studentAssessment)
        .set({
          status: 1,
          updatedAt: new Date().toISOString(),
        } as any)
        .where(eq(studentAssessment.id, assignment.id));

      // 5. Calculate level and persist
      // Read in this transaction, not beside it. Each request has a
      // connection of its own now, and a submit that held one and waited
      // for a second would, with a class submitting together, leave every
      // connection held by a request waiting for another.
      const level = await this.calculateStudentLevel(scored.percentage, tx);

      await tx.insert(studentLevelRelation).values({
        studentId,
        levelId: level.id,
        aiAssessmentId: assessmentId,
        bootcampId: assessmentRow.bootcampId,
        assignedAt: new Date().toISOString(),
      });

      return {
        score: scored.score,
        totalQuestions: scored.totalQuestions,
        percentage: scored.percentage,
        level: {
          grade: level.grade,
          meaning: level.meaning,
          hardship: level.hardship,
        },
        questions: scored.questions,
      };
    });

    if ('alreadySubmitted' in outcome) {
      return this.getSubmitScoreResult(studentId, assessmentId);
    }
    return outcome;
  }

  async getSubmitScoreResult(studentId: number, assessmentId: number) {
    const [assignment] = await this.db
      .select({
        status: studentAssessment.status,
        questionSetId: studentAssessment.questionSetId,
      })
      .from(studentAssessment)
      .innerJoin(
        aiAssessment,
        eq(aiAssessment.id, studentAssessment.aiAssessmentId),
      )
      .where(
        and(
          madeByEarlierFlow(),
          eq(studentAssessment.studentId, studentId),
          eq(studentAssessment.aiAssessmentId, assessmentId),
        ),
      )
      .limit(1);

    if (!assignment || assignment.status !== 1) {
      throw new NotFoundException(
        'Assessment result not found or not completed',
      );
    }

    const answerRows = await this.db
      .select({
        questionId: studentAnswers.questionId,
        selectedOption: studentAnswers.selectedOption,
      })
      .from(studentAnswers)
      .where(
        and(
          eq(studentAnswers.studentId, studentId),
          eq(studentAnswers.aiAssessmentId, assessmentId),
        ),
      );

    if (!answerRows.length) {
      throw new NotFoundException('Assessment result not found');
    }

    const questionIds = answerRows.map((r) => r.questionId);
    const correctRows = await this.db
      .select({
        id: zuvyQuestions.id,
        correctOption: zuvyQuestions.correctOption,
      })
      .from(zuvyQuestions)
      .where(inArray(zuvyQuestions.id, questionIds));

    const correctMap = new Map<number, number>();
    for (const row of correctRows) {
      correctMap.set(row.id, row.correctOption);
    }

    const ordered = [...answerRows];
    if (assignment.questionSetId) {
      const positions = await this.db
        .select({
          questionId: aiAssessmentQuestions.questionId,
          position: aiAssessmentQuestions.position,
        })
        .from(aiAssessmentQuestions)
        .where(
          and(
            eq(aiAssessmentQuestions.questionSetId, assignment.questionSetId),
            inArray(aiAssessmentQuestions.questionId, questionIds),
          ),
        );

      const posMap = new Map(
        positions.map((p) => [p.questionId, p.position] as const),
      );
      ordered.sort((a, b) => {
        const pa = posMap.get(a.questionId) ?? 999999;
        const pb = posMap.get(b.questionId) ?? 999999;
        if (pa !== pb) return pa - pb;
        return a.questionId - b.questionId;
      });
    } else {
      ordered.sort((a, b) => a.questionId - b.questionId);
    }

    // The order the student saw the questions in (see getStudentQuestions).
    const inStudentOrder = assignment.questionSetId
      ? orderForStudent(ordered, assessmentId, studentId)
      : ordered;

    const questionDetails = inStudentOrder.map((r) => {
      const correctOption = correctMap.get(r.questionId) ?? null;
      const selectedOption = r.selectedOption ?? null;
      const isCorrect =
        selectedOption !== null &&
        correctOption !== null &&
        selectedOption === correctOption;

      return {
        questionId: r.questionId,
        correctOption,
        selectedOption,
        isCorrect,
      };
    });

    let score = 0;
    for (const q of questionDetails) {
      if (q.isCorrect) score++;
    }
    const totalQuestions = questionDetails.length;
    const percentage =
      totalQuestions > 0
        ? Math.round((score / totalQuestions) * 100 * 100) / 100
        : 0;

    const [levelFromDb] = await this.db
      .select({
        grade: levels.grade,
        meaning: levels.meaning,
        hardship: levels.hardship,
      })
      .from(studentLevelRelation)
      .innerJoin(levels, eq(studentLevelRelation.levelId, levels.id))
      .where(
        and(
          eq(studentLevelRelation.studentId, studentId),
          eq(studentLevelRelation.aiAssessmentId, assessmentId),
        ),
      )
      .orderBy(desc(studentLevelRelation.id))
      .limit(1);

    let levelPayload: {
      grade: string;
      meaning: string | null;
      hardship: string | null;
    };
    if (levelFromDb) {
      levelPayload = levelFromDb;
    } else {
      const level = await this.calculateStudentLevel(percentage);
      levelPayload = {
        grade: level.grade,
        meaning: level.meaning,
        hardship: level.hardship,
      };
    }

    return {
      score,
      totalQuestions,
      percentage,
      level: levelPayload,
      questions: questionDetails,
    };
  }

  /**
   * Time-window status: expired when now is past endDatetime (if set);
   * active when not draft, not expired, and start time has been reached.
   */
  async getAssessmentTimeStatus(assessmentId: number) {
    const [row] = await this.db
      .select({
        id: aiAssessment.id,
        status: aiAssessment.status,
        startDatetime: aiAssessment.startDatetime,
        endDatetime: aiAssessment.endDatetime,
      })
      .from(aiAssessment)
      .where(and(eq(aiAssessment.id, assessmentId), madeByEarlierFlow()))
      .limit(1);

    if (!row) {
      throw new NotFoundException('Assessment not found');
    }

    const now = new Date();
    const end = row.endDatetime ? new Date(row.endDatetime) : null;
    const start = row.startDatetime ? new Date(row.startDatetime) : null;

    const expired = end !== null && now > end;

    let active = false;
    if (row.status !== 'draft' && !expired) {
      if (row.status === 'published') {
        active = start === null || now >= start;
      } else if (row.status === 'scheduled') {
        active = start !== null && now >= start;
      }
    }

    return {
      assessmentId: row.id,
      status: row.status,
      startDatetime: row.startDatetime,
      endDatetime: row.endDatetime,
      expired,
      active,
    };
  }

  private isAssessmentAvailable(
    status: string,
    startDatetime: string | null,
  ): boolean {
    if (status === 'published') return true;
    if (status === 'scheduled') {
      if (!startDatetime) return false;
      return new Date(startDatetime) <= new Date();
    }
    return false;
  }

  /**
   * The grade a percentage earns, and with it the question set the student
   * gets next.
   *
   * This used to test each band independently, in whatever order the rows came
   * back, and got two things wrong. D carries a scoreMax of 59 and no
   * scoreMin, so it matched every score at or below 59 and answered before E
   * was ever reached; E was unreachable. And because the bands stop at whole
   * numbers while the score is rounded to two decimals, a percentage such as
   * 89.47 - seventeen right out of nineteen - fell between A and A+, matched
   * nothing, and hit the fallback, recording a near-A+ result as "requires
   * intervention".
   *
   * resolveLevelBand walks the bands as a continuous ladder instead, so every
   * score lands somewhere and the answer does not depend on row order.
   */
  private async calculateStudentLevel(
    score: number,
    db: Pick<NodePgDatabase, 'select'> = this.db,
  ) {
    const allLevels = await db.select().from(levels);

    const level = resolveLevelBand(allLevels, score);
    if (level) return level;

    // No bands seeded at all. POST /level/seed has not been run in this
    // schema, and there is nothing to grade against.
    this.logger?.warn?.(
      'No level bands found; run POST /level/seed for this schema.',
    );
    return allLevels[allLevels.length - 1];
  }

  async findAllAssessmentOfAStudent(
    userId: number,
    bootcampId: number | string,
    chapterId?: number | string,
    moduleId?: number | string,
  ) {
    if (!userId) return [];

    const parsedBootcampId = Number(bootcampId);
    if (Number.isNaN(parsedBootcampId)) return [];

    const conditions: any[] = [
      // The redesign's assessments have their own student routes; listed
      // here they would carry the id of the student's set, and with it
      // their level.
      madeByEarlierFlow(),
      eq(studentAssessment.studentId, Number(userId)),
      eq(aiAssessment.bootcampId, parsedBootcampId),
      or(
        eq(aiAssessment.status, 'published'),
        and(
          eq(aiAssessment.status, 'scheduled'),
          sql`${aiAssessment.startDatetime} <= now()`,
        ),
      ),
    ];

    const parsedChapterId =
      chapterId !== undefined && chapterId !== null && chapterId !== ''
        ? Number(chapterId)
        : undefined;
    const parsedModuleId =
      moduleId !== undefined && moduleId !== null && moduleId !== ''
        ? Number(moduleId)
        : undefined;

    if (typeof parsedChapterId === 'number' && !Number.isNaN(parsedChapterId)) {
      conditions.push(eq(aiAssessment.chapterId, parsedChapterId));
    }
    if (typeof parsedModuleId === 'number' && !Number.isNaN(parsedModuleId)) {
      conditions.push(eq(aiAssessment.moduleId, parsedModuleId));
    }

    const assessments = await this.db
      .select({
        id: aiAssessment.id,
        bootcampId: aiAssessment.bootcampId,
        chapterId: aiAssessment.chapterId,
        chapterIds: aiAssessment.chapterIds,
        moduleId: aiAssessment.moduleId,
        title: aiAssessment.title,
        description: aiAssessment.description,
        totalNumberOfQuestions: aiAssessment.totalNumberOfQuestions,
        startDatetime: aiAssessment.startDatetime,
        endDatetime: aiAssessment.endDatetime,
        assessmentStatus: aiAssessment.status,
        studentStatus: studentAssessment.status,
        questionSetId: studentAssessment.questionSetId,
      })
      .from(studentAssessment)
      .innerJoin(
        aiAssessment,
        eq(studentAssessment.aiAssessmentId, aiAssessment.id),
      )
      .where(and(...conditions));

    return assessments.map(({ chapterIds, ...assessment }) => ({
      ...assessment,
      // `chapterId` is the assessment's primary chapter. Include it even for
      // assessments created before the optional chapter_ids field was saved.
      selectedChapterids: Array.from(
        new Set([
          assessment.chapterId,
          ...(Array.isArray(chapterIds) ? chapterIds : []),
        ]),
      ),
    }));
  }

  async getStudentQuestions(userId: number, aiAssessmentId: number) {
    const rows = await this.db
      .select({
        studentStatus: studentAssessment.status,
        questionSetId: studentAssessment.questionSetId,
        assessmentStatus: aiAssessment.status,
        startDatetime: aiAssessment.startDatetime,
      })
      .from(studentAssessment)
      .innerJoin(
        aiAssessment,
        eq(studentAssessment.aiAssessmentId, aiAssessment.id),
      )
      .where(
        and(
          madeByEarlierFlow(),
          eq(studentAssessment.studentId, userId),
          eq(studentAssessment.aiAssessmentId, aiAssessmentId),
        ),
      )
      .limit(1);

    if (!rows.length) {
      throw new NotFoundException(
        'No assessment assignment found for this student',
      );
    }

    const row = rows[0];

    if (!this.isAssessmentAvailable(row.assessmentStatus, row.startDatetime)) {
      throw new BadRequestException('Assessment is not yet available');
    }

    if (!row.questionSetId) {
      throw new BadRequestException(
        'No question set has been assigned to this student yet',
      );
    }

    const questions = await this.db
      .select({
        questionId: aiAssessmentQuestions.questionId,
        position: aiAssessmentQuestions.position,
        question: zuvyQuestions.question,
        options: zuvyQuestions.options,
        difficulty: zuvyQuestions.difficulty,
        topic: zuvyQuestions.topicName,
        language: zuvyQuestions.language,
      })
      .from(aiAssessmentQuestions)
      .innerJoin(
        zuvyQuestions,
        eq(aiAssessmentQuestions.questionId, zuvyQuestions.id),
      )
      .where(eq(aiAssessmentQuestions.questionSetId, row.questionSetId))
      .orderBy(asc(aiAssessmentQuestions.position));

    // Same questions as everyone at this level, in this student's own order.
    // `position` is renumbered to match, so a client that numbers or sorts
    // questions by it shows them as listed here.
    return {
      aiAssessmentId,
      questionSetId: row.questionSetId,
      studentStatus: row.studentStatus,
      questions: orderForStudent(questions, aiAssessmentId, userId).map(
        (q, index) => ({ ...q, position: index + 1 }),
      ),
    };
  }

}
