import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import { aiAssessmentQuestions } from 'src/ai-assessment/ai-assessment.questions.schema';
import { QuestionExplanationService } from 'src/ai-assessment/question-explanation.service';
import { orderForStudent } from 'src/ai-assessment/student-question-order.util';
import { scoreSubmission } from 'src/ai-assessment/submit-score.util';
import { DRIZZLE_DB } from 'src/db/constant';
import { aiAssessment, madeByWizard } from 'src/db/schema/ai-assessment';
import {
  ViolationType,
  aiAssessmentViolations,
} from 'src/db/schema/assessmentViolation';
import { levels } from 'src/db/schema/level';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { studentLevelRelation } from 'src/db/schema/studentLevel';
import { resolveLevelBand } from 'src/level/level-band.util';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import { AssessmentRow } from './adaptive-access.service';
import { displayStatusOf, pickCurrent } from './assessment-state.util';
import {
  SUBMIT_GRACE_MS,
  deadlineFor,
  levelCodeFor,
  passedAt,
  secondsLeft,
  setForLevel,
  studentStateOf,
  timeIsUp,
} from './attempt.util';
import { fail } from './errors';
import { ModuleContentService } from './module-content.service';
import { gradedChaptersOf } from './module-content.util';
import { Tx } from './pool.service';
import { levelSignalScore } from './pool-plan.util';

export type AttemptRow = typeof studentAssessment.$inferSelect;
export type SubmissionType = 'manual' | 'timer' | 'violations';
export type SubmittedAnswer = {
  questionId: number;
  selectedOption?: number | null;
};

const answerKey = [
  studentAnswers.studentId,
  studentAnswers.aiAssessmentId,
  studentAnswers.questionId,
];

/**
 * One student's attempt at an adaptive assessment: starting it, saving
 * answers as they go, proctoring violations, and submitting - by hand, by
 * the timer, or by the violation limit.
 *
 * The student's row in student_assessment is the attempt. Everything that
 * ends an attempt goes through finalizeIn, under a lock on that row, so two
 * things ending it at once - a submit and the last violation, say - still
 * record one result.
 */
@Injectable()
export class AttemptService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly moduleContent: ModuleContentService,
    private readonly explanations: QuestionExplanationService,
  ) {}

  // ─── What the student sees ───────────────────────────────────────────

  /**
   * The student's card for the module's assessment: the one saved last
   * among those scheduled or published. A draft or deleted assessment is
   * never shown.
   */
  async state(moduleId: number, studentId: number) {
    const module = await this.moduleContent.moduleInfo(moduleId);
    if (!module) {
      throw fail(404, 'MODULE_NOT_FOUND', 'That module does not exist.');
    }
    await this.assertEnrolled(module.bootcampId, studentId);

    const current = pickCurrent(await this.moduleAssessments(moduleId));
    if (!current) return { assessmentId: null };

    const attempt = await this.closeIfTimeUp(
      current,
      await this.attemptOf(current.id, studentId),
    );
    return this.card(current, attempt);
  }

  private card(assessment: AssessmentRow, attempt: AttemptRow | null) {
    const state = studentStateOf(displayStatusOf(assessment), attempt);
    return {
      assessmentId: assessment.id,
      title: assessment.title,
      state,
      opensAt: assessment.startDatetime,
      endsAt: assessment.endDatetime,
      questions: assessment.totalNumberOfQuestions,
      timeLimitMinutes: assessment.timeLimitMinutes,
      passingPercentage: assessment.passingPercentage,
      proctoring: {
        copyPaste: assessment.proctorCopyPaste,
        tabChange: assessment.proctorTabChange,
        maxViolations: assessment.maxViolations,
      },
      attempt:
        state === 'in_progress' && attempt
          ? {
              startedAt: attempt.startedAt,
              deadlineAt: attempt.deadlineAt,
              secondsLeft: secondsLeft(attempt.deadlineAt),
              violationCount: attempt.violationCount,
            }
          : null,
      result:
        state === 'completed' && attempt
          ? this.resultOf(assessment, attempt)
          : null,
    };
  }

  /** The outcome of a submitted attempt. No set, level or Baseline tag. */
  private resultOf(assessment: AssessmentRow, attempt: AttemptRow) {
    return {
      score: attempt.score,
      totalQuestions: attempt.totalQuestions,
      percentage:
        attempt.percentage === null ? null : Number(attempt.percentage),
      passed: attempt.passed,
      passingPercentage: assessment.passingPercentage,
      submittedAt: attempt.submittedAt,
      submissionType: attempt.submissionType,
    };
  }

  // ─── Start and resume ────────────────────────────────────────────────

  /**
   * Starts the attempt, or returns it if it is already running.
   *
   * The first start chooses the student's set from their results at this
   * moment and starts the clock. Any later call - a reload - gets the same
   * set, the same start and the same deadline, with the answers saved so
   * far.
   */
  async start(assessmentId: number, studentId: number) {
    const assessment = await this.assessment(assessmentId);
    await this.assertEnrolled(assessment.bootcampId, studentId);

    let attempt = await this.attemptOf(assessmentId, studentId);
    if (attempt?.status === 1) {
      throw fail(
        409,
        'ATTEMPT_ALREADY_SUBMITTED',
        'You have already submitted this assessment.',
      );
    }

    if (attempt?.startedAt) {
      attempt = await this.closeIfTimeUp(assessment, attempt);
      if (attempt?.status === 1) {
        throw fail(
          409,
          'ATTEMPT_TIME_UP',
          'Your time is up. Your answers were submitted.',
        );
      }
    } else {
      await this.assertCanBegin(assessment);
      attempt = await this.begin(
        assessment,
        studentId,
        await this.chooseSet(assessment, studentId),
      );
    }
    return this.attemptPayload(assessment, attempt!, studentId);
  }

  /** Only the module's current assessment can be started, and only while open. */
  private async assertCanBegin(assessment: AssessmentRow) {
    const display = displayStatusOf(assessment);
    if (display === 'draft') {
      throw fail(
        404,
        'ASSESSMENT_NOT_FOUND',
        'That assessment does not exist.',
      );
    }
    if (display === 'scheduled') {
      throw fail(
        409,
        'ASSESSMENT_NOT_OPEN',
        'This assessment has not opened yet.',
        { opensAt: assessment.startDatetime },
      );
    }
    if (display === 'ended') {
      throw fail(409, 'ASSESSMENT_ENDED', 'This assessment has ended.', {
        endedAt: assessment.endDatetime,
      });
    }
    if (assessment.moduleId !== null) {
      const current = pickCurrent(
        await this.moduleAssessments(assessment.moduleId),
      );
      if (current?.id !== assessment.id) {
        throw fail(
          409,
          'ASSESSMENT_NOT_OPEN',
          'A newer assessment has replaced this one.',
        );
      }
    }
  }

  /**
   * The set for this student: a Baseline's one set, or the set of the level
   * their results in the chosen chapters earn. No results is Set C.
   */
  private async chooseSet(
    assessment: AssessmentRow,
    studentId: number,
  ): Promise<{ setId: number; signal: number | null }> {
    const sets = await this.db
      .select({
        id: aiAssessmentQuestionSets.id,
        levelCode: aiAssessmentQuestionSets.levelCode,
      })
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, assessment.id))
      .orderBy(asc(aiAssessmentQuestionSets.setIndex));
    if (sets.length === 0) {
      throw fail(
        409,
        'POOL_NOT_BUILT',
        'This assessment has no questions yet.',
      );
    }
    if (sets.length === 1) return { setId: sets[0].id, signal: null };

    const entries = assessment.levelSignal ?? [];
    let signal: number | null = null;
    if (entries.length > 0 && assessment.moduleId !== null) {
      const counted = new Set(entries.map((e) => e.chapterId));
      const chapters = gradedChaptersOf(
        await this.moduleContent.chaptersOfModule(assessment.moduleId),
      ).filter((c) => counted.has(c.chapterId));
      const results = await this.moduleContent.resultsFor(chapters, [
        studentId,
      ]);
      signal = levelSignalScore(entries, results.get(studentId) ?? new Map());
    }

    const bands = await this.db
      .select({
        grade: levels.grade,
        scoreMin: levels.scoreMin,
        scoreMax: levels.scoreMax,
      })
      .from(levels);
    return {
      setId: setForLevel(sets, levelCodeFor(bands, signal))!.id,
      signal,
    };
  }

  /**
   * Records the start. If two requests start at once, the second finds the
   * first's start already there and returns it untouched.
   */
  private begin(
    assessment: AssessmentRow,
    studentId: number,
    chosen: { setId: number; signal: number | null },
  ): Promise<AttemptRow> {
    return this.db.transaction(async (tx) => {
      await tx
        .insert(studentAssessment)
        .values({ studentId, aiAssessmentId: assessment.id, status: 0 })
        .onConflictDoNothing();
      const row = await this.lockAttempt(tx, assessment.id, studentId);
      if (row!.startedAt) return row!;

      const startedAt = new Date();
      const [started] = await tx
        .update(studentAssessment)
        .set({
          questionSetId: chosen.setId,
          startedAt: startedAt.toISOString(),
          deadlineAt:
            deadlineFor(
              startedAt,
              assessment.timeLimitMinutes,
              assessment.endDatetime,
            )?.toISOString() ?? null,
          levelSignalScore:
            chosen.signal === null ? null : String(chosen.signal),
          updatedAt: startedAt.toISOString(),
        })
        .where(eq(studentAssessment.id, row!.id))
        .returning();
      return started;
    });
  }

  /** The running attempt: questions in the student's order, answers so far. */
  private async attemptPayload(
    assessment: AssessmentRow,
    attempt: AttemptRow,
    studentId: number,
  ) {
    const [questions, answers] = await Promise.all([
      this.db
        .select({
          questionId: aiAssessmentQuestions.questionId,
          question: zuvyQuestions.question,
          options: zuvyQuestions.options,
        })
        .from(aiAssessmentQuestions)
        .innerJoin(
          zuvyQuestions,
          eq(zuvyQuestions.id, aiAssessmentQuestions.questionId),
        )
        .where(eq(aiAssessmentQuestions.questionSetId, attempt.questionSetId!))
        .orderBy(asc(aiAssessmentQuestions.position)),
      this.savedAnswers(this.db, assessment.id, studentId),
    ]);
    const chosen = new Map(
      answers.map((a) => [a.questionId, a.selectedOption]),
    );

    return {
      assessmentId: assessment.id,
      title: assessment.title,
      endsAt: assessment.endDatetime,
      startedAt: attempt.startedAt,
      deadlineAt: attempt.deadlineAt,
      secondsLeft: secondsLeft(attempt.deadlineAt),
      violationCount: attempt.violationCount,
      maxViolations: assessment.maxViolations,
      proctoring: {
        copyPaste: assessment.proctorCopyPaste,
        tabChange: assessment.proctorTabChange,
      },
      questions: orderForStudent(questions, assessment.id, studentId).map(
        (q, index) => ({
          questionId: q.questionId,
          position: index + 1,
          question: q.question,
          options: q.options,
          selectedOption: chosen.get(q.questionId) ?? null,
        }),
      ),
    };
  }

  // ─── During the attempt ──────────────────────────────────────────────

  /**
   * "Save & Next": stores one answer, replacing any earlier one.
   *
   * Under the attempt's lock, so a save and a submit arriving together take
   * turns: an answer is stored before the attempt is scored or refused
   * after, never slipped in between.
   *
   * After the deadline a save is refused. The attempt itself is left open
   * through the short grace a submit is allowed, so a submit already on its
   * way still lands with the answers it carries; once the grace is over the
   * attempt is closed here, scored from what was saved in time.
   */
  async saveAnswer(
    assessmentId: number,
    questionId: number,
    selectedOption: number | null,
    studentId: number,
  ) {
    const assessment = await this.assessment(assessmentId);
    const saved = await this.db.transaction(async (tx) => {
      const attempt = await this.lockAttempt(tx, assessmentId, studentId);
      if (!attempt?.startedAt) {
        throw fail(404, 'ATTEMPT_NOT_FOUND', 'Start the assessment first.');
      }
      if (attempt.status === 1) {
        throw fail(
          409,
          'ATTEMPT_ALREADY_SUBMITTED',
          'You have already submitted this assessment.',
        );
      }
      const now = new Date();
      if (timeIsUp(attempt.deadlineAt, now)) {
        if (timeIsUp(attempt.deadlineAt, now, SUBMIT_GRACE_MS)) {
          await this.finalizeIn(tx, assessment, attempt, 'timer');
        }
        // Reported after the transaction: raising it here would undo the
        // close just made.
        return null;
      }

      const [inSet] = await tx
        .select({ id: aiAssessmentQuestions.id })
        .from(aiAssessmentQuestions)
        .where(
          and(
            eq(aiAssessmentQuestions.questionSetId, attempt.questionSetId!),
            eq(aiAssessmentQuestions.questionId, questionId),
          ),
        )
        .limit(1);
      if (!inSet) {
        throw fail(
          400,
          'QUESTION_NOT_IN_SET',
          'That question is not part of your assessment.',
        );
      }

      const answeredAt = now.toISOString();
      await tx
        .insert(studentAnswers)
        .values({
          studentId,
          aiAssessmentId: assessmentId,
          questionId,
          selectedOption,
          isCorrect: 0,
          answeredAt,
        })
        .onConflictDoUpdate({
          target: answerKey,
          set: { selectedOption, answeredAt },
        });

      const [{ count }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(studentAnswers)
        .where(
          and(
            eq(studentAnswers.studentId, studentId),
            eq(studentAnswers.aiAssessmentId, assessmentId),
            isNotNull(studentAnswers.selectedOption),
          ),
        );
      return {
        saved: true,
        answered: Number(count),
        secondsLeft: secondsLeft(attempt.deadlineAt),
      };
    });

    if (!saved) {
      throw fail(409, 'ATTEMPT_TIME_UP', 'Your time is up.');
    }
    return saved;
  }

  /**
   * Records a proctoring violation, and submits the attempt when the count
   * reaches the limit.
   *
   * A kind that is not being tracked is not counted, and neither is anything
   * after the attempt is over. The count is taken under the row's lock, so
   * two violations reported together become "1 of 3" and "2 of 3", never two
   * firsts.
   */
  async violation(
    assessmentId: number,
    type: ViolationType,
    studentId: number,
  ) {
    const assessment = await this.assessment(assessmentId);
    const limit = assessment.maxViolations;
    const tracked =
      type === 'tab_change'
        ? assessment.proctorTabChange
        : assessment.proctorCopyPaste;

    return this.db.transaction(async (tx) => {
      const row = await this.lockAttempt(tx, assessmentId, studentId);
      if (!row?.startedAt) {
        throw fail(404, 'ATTEMPT_NOT_FOUND', 'Start the assessment first.');
      }
      // Nothing counts once the attempt is over, by a submit or by the
      // clock: what a student does after their time is up is not part of it.
      if (
        row.status === 1 ||
        !tracked ||
        limit === null ||
        timeIsUp(row.deadlineAt)
      ) {
        return {
          count: row.violationCount,
          limit,
          autoSubmitted: false,
          counted: false,
        };
      }

      const sequence = row.violationCount + 1;
      const autoSubmitted = sequence >= limit;
      await tx.insert(aiAssessmentViolations).values({
        studentAssessmentId: row.id,
        type,
        sequence,
        action: autoSubmitted ? 'auto_submitted' : 'warning',
      });
      await tx
        .update(studentAssessment)
        .set({ violationCount: sequence })
        .where(eq(studentAssessment.id, row.id));
      if (autoSubmitted) {
        await this.finalizeIn(tx, assessment, row, 'violations');
      }
      return { count: sequence, limit, autoSubmitted, counted: true };
    });
  }

  // ─── Submitting ──────────────────────────────────────────────────────

  /**
   * Submits the attempt and returns the result.
   *
   * Answers sent with the submit are laid over the saved ones, unless the
   * submit is late: after the deadline and its short grace, only what was
   * saved in time counts. A second submit returns the result already
   * recorded.
   */
  async submit(
    assessmentId: number,
    answers: SubmittedAnswer[],
    studentId: number,
  ) {
    const assessment = await this.assessment(assessmentId);
    return this.db.transaction(async (tx) => {
      const row = await this.lockAttempt(tx, assessmentId, studentId);
      if (!row?.startedAt) {
        throw fail(404, 'ATTEMPT_NOT_FOUND', 'Start the assessment first.');
      }
      if (row.status === 1) return this.resultOf(assessment, row);

      const late = timeIsUp(row.deadlineAt, new Date(), SUBMIT_GRACE_MS);
      return this.finalizeIn(
        tx,
        assessment,
        row,
        late ? 'timer' : 'manual',
        late ? [] : answers,
      );
    });
  }

  /** Ends an attempt outside any transaction of the caller's. */
  private finalize(
    assessment: AssessmentRow,
    studentId: number,
    type: SubmissionType,
  ) {
    return this.db.transaction(async (tx) => {
      const row = await this.lockAttempt(tx, assessment.id, studentId);
      if (!row?.startedAt || row.status === 1) return row ?? null;
      await this.finalizeIn(tx, assessment, row, type);
      return this.lockAttempt(tx, assessment.id, studentId);
    });
  }

  /**
   * Scores the attempt against the student's whole set and records it.
   *
   * Every question of the set gets an answer row - unanswered ones too - so
   * the result always adds up to the set, whatever the client sent. The
   * caller holds the lock on `row`.
   */
  private async finalizeIn(
    tx: Tx,
    assessment: AssessmentRow,
    row: AttemptRow,
    type: SubmissionType,
    finalAnswers: SubmittedAnswer[] = [],
  ) {
    const [setQuestions, saved] = await Promise.all([
      tx
        .select({
          questionId: aiAssessmentQuestions.questionId,
          correctOption: zuvyQuestions.correctOption,
        })
        .from(aiAssessmentQuestions)
        .innerJoin(
          zuvyQuestions,
          eq(zuvyQuestions.id, aiAssessmentQuestions.questionId),
        )
        .where(eq(aiAssessmentQuestions.questionSetId, row.questionSetId!))
        .orderBy(asc(aiAssessmentQuestions.position)),
      this.savedAnswers(tx, assessment.id, row.studentId),
    ]);

    const chosen = new Map<number, number | null>(
      saved.map((s) => [s.questionId, s.selectedOption]),
    );
    for (const answer of finalAnswers) {
      // Only an explicit null clears an answer. An entry with no choice in
      // it - what a client sends for a value it never set - used to wipe
      // the answer the student had saved.
      if (answer.selectedOption === undefined) continue;
      chosen.set(Number(answer.questionId), answer.selectedOption);
    }
    const scored = scoreSubmission(
      setQuestions,
      [...chosen].map(([questionId, selectedOption]) => ({
        questionId,
        correctOptionSelectedByStudents: selectedOption,
      })),
    );

    const now = new Date().toISOString();
    if (scored.questions.length > 0) {
      await tx
        .insert(studentAnswers)
        .values(
          scored.questions.map((q) => ({
            studentId: row.studentId,
            aiAssessmentId: assessment.id,
            questionId: q.questionId,
            selectedOption: q.selectedOption,
            isCorrect: q.isCorrect ? 1 : 0,
            answeredAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: answerKey,
          set: {
            selectedOption: sql`excluded.selected_option`,
            isCorrect: sql`excluded.is_correct`,
          },
        });
    }

    const [submitted] = await tx
      .update(studentAssessment)
      .set({
        status: 1,
        submittedAt: now,
        submissionType: type,
        score: scored.score,
        totalQuestions: scored.totalQuestions,
        percentage: String(scored.percentage),
        passed: passedAt(scored.percentage, assessment.passingPercentage),
        updatedAt: now,
      })
      .where(eq(studentAssessment.id, row.id))
      .returning();

    await this.recordLevel(tx, assessment, row.studentId, scored.percentage);
    return this.resultOf(assessment, submitted);
  }

  /** The level this result earns, kept as the earlier flow kept it. */
  private async recordLevel(
    tx: Tx,
    assessment: AssessmentRow,
    studentId: number,
    percentage: number,
  ) {
    const bands = await tx
      .select({
        id: levels.id,
        grade: levels.grade,
        scoreMin: levels.scoreMin,
        scoreMax: levels.scoreMax,
      })
      .from(levels);
    const band = resolveLevelBand(bands, percentage);
    if (!band) return;
    await tx
      .insert(studentLevelRelation)
      .values({
        studentId,
        levelId: band.id,
        aiAssessmentId: assessment.id,
        bootcampId: assessment.bootcampId,
        assignedAt: new Date().toISOString(),
      })
      .onConflictDoNothing();
  }

  /**
   * Ends an attempt whose time ran out without a submit, scoring it from the
   * answers saved in time. Nothing watches the clock: this runs the first
   * time anyone looks at the attempt after its deadline.
   */
  private async closeIfTimeUp(
    assessment: AssessmentRow,
    attempt: AttemptRow | null,
  ): Promise<AttemptRow | null> {
    if (
      !attempt?.startedAt ||
      attempt.status === 1 ||
      !timeIsUp(attempt.deadlineAt, new Date(), SUBMIT_GRACE_MS)
    ) {
      return attempt;
    }
    return this.finalize(assessment, attempt.studentId, 'timer');
  }

  /** Ends every attempt at the assessment whose time has run out. */
  async closeExpired(assessment: AssessmentRow) {
    await this.closeOpen(assessment, new Date(Date.now() - SUBMIT_GRACE_MS));
  }

  /**
   * Ends every attempt at the assessment that was started and not
   * submitted, whatever its deadline. For an assessment about to be
   * deleted: after that nothing reads it again, so nothing would close them.
   */
  async closeStarted(assessment: AssessmentRow) {
    await this.closeOpen(assessment, null);
  }

  /**
   * Ends the attempts of a module's assessments whose time has run out.
   *
   * A grade counts submitted attempts only, and an attempt left open when
   * its time ran out is closed the next time it is read. This is that read
   * for the grade pages, so a grade never waits on someone opening the
   * assessment's submissions.
   */
  async closeExpiredInModule(moduleId: number) {
    for (const assessment of await this.moduleAssessments(moduleId)) {
      await this.closeExpired(assessment);
    }
  }

  private async closeOpen(assessment: AssessmentRow, before: Date | null) {
    const open = await this.db
      .select({ studentId: studentAssessment.studentId })
      .from(studentAssessment)
      .where(
        and(
          eq(studentAssessment.aiAssessmentId, assessment.id),
          eq(studentAssessment.status, 0),
          isNotNull(studentAssessment.startedAt),
          before === null
            ? undefined
            : lt(studentAssessment.deadlineAt, before.toISOString()),
        ),
      );
    for (const { studentId } of open) {
      await this.finalize(assessment, studentId, 'timer');
    }
  }

  // ─── After submitting ────────────────────────────────────────────────

  /** The result with every question, in the order the student saw them. */
  async result(assessmentId: number, studentId: number) {
    const assessment = await this.assessment(assessmentId);
    const attempt = await this.closeIfTimeUp(
      assessment,
      await this.attemptOf(assessmentId, studentId),
    );
    if (attempt?.status !== 1) {
      throw fail(
        409,
        'ATTEMPT_NOT_SUBMITTED',
        'Results are available after you submit.',
      );
    }

    const [questions, answers] = await Promise.all([
      attempt.questionSetId === null
        ? []
        : this.db
            .select({
              questionId: aiAssessmentQuestions.questionId,
              question: zuvyQuestions.question,
              options: zuvyQuestions.options,
              correctOption: zuvyQuestions.correctOption,
            })
            .from(aiAssessmentQuestions)
            .innerJoin(
              zuvyQuestions,
              eq(zuvyQuestions.id, aiAssessmentQuestions.questionId),
            )
            .where(
              eq(aiAssessmentQuestions.questionSetId, attempt.questionSetId),
            )
            .orderBy(asc(aiAssessmentQuestions.position)),
      this.savedAnswers(this.db, assessmentId, studentId),
    ]);
    const recorded = new Map(answers.map((a) => [a.questionId, a]));
    // One set's key is the key for every classmate still to take it, so
    // which answers were right is held back until the assessment has ended.
    const answersVisible = displayStatusOf(assessment) === 'ended';

    return {
      assessmentId: assessment.id,
      title: assessment.title,
      ...this.resultOf(assessment, attempt),
      answersVisible,
      questions: orderForStudent(questions, assessment.id, studentId).map(
        (q, index) => {
          const answer = recorded.get(q.questionId);
          return {
            questionId: q.questionId,
            position: index + 1,
            question: q.question,
            options: q.options,
            selectedOption: answer?.selectedOption ?? null,
            correctOption: answersVisible ? q.correctOption : null,
            // The mark recorded when the attempt was scored, so the list
            // always adds up to the score beside it - also after a
            // question's answer key is corrected.
            isCorrect: answersVisible ? answer?.isCorrect === 1 : null,
          };
        },
      ),
    };
  }

  /**
   * Why a question's correct option is right, for a question of the
   * student's own set: the explanation the earlier flow gives, kept once per
   * question.
   *
   * Given as soon as the student has submitted, even while the assessment is
   * still open and the result holds back which answers were right. That was
   * the product owner's choice on 16 December 2026.
   */
  async explanation(
    assessmentId: number,
    questionId: number,
    studentId: number,
  ) {
    const assessment = await this.assessment(assessmentId);
    const attempt = await this.closeIfTimeUp(
      assessment,
      await this.attemptOf(assessmentId, studentId),
    );
    if (attempt?.status !== 1) {
      throw fail(
        409,
        'ATTEMPT_NOT_SUBMITTED',
        'Explanations are available after you submit.',
      );
    }
    const [inSet] = await this.db
      .select({ id: aiAssessmentQuestions.id })
      .from(aiAssessmentQuestions)
      .where(
        and(
          eq(aiAssessmentQuestions.questionSetId, attempt.questionSetId!),
          eq(aiAssessmentQuestions.questionId, questionId),
        ),
      )
      .limit(1);
    if (!inSet) {
      throw fail(
        400,
        'QUESTION_NOT_IN_SET',
        'That question is not part of your assessment.',
      );
    }
    return this.explanations.explanationFor(questionId);
  }

  // ─── Shared ──────────────────────────────────────────────────────────

  /** The assessment, unless it was deleted. */
  private async assessment(id: number): Promise<AssessmentRow> {
    const [row] = await this.db
      .select()
      .from(aiAssessment)
      .where(
        and(
          eq(aiAssessment.id, id),
          isNull(aiAssessment.deletedAt),
          madeByWizard(),
        ),
      )
      .limit(1);
    if (!row) {
      throw fail(
        404,
        'ASSESSMENT_NOT_FOUND',
        'That assessment does not exist.',
      );
    }
    return row;
  }

  private moduleAssessments(moduleId: number) {
    return this.db
      .select()
      .from(aiAssessment)
      .where(
        and(
          eq(aiAssessment.moduleId, moduleId),
          isNull(aiAssessment.deletedAt),
          madeByWizard(),
        ),
      );
  }

  private async attemptOf(
    assessmentId: number,
    studentId: number,
  ): Promise<AttemptRow | null> {
    const [row] = await this.db
      .select()
      .from(studentAssessment)
      .where(
        and(
          eq(studentAssessment.aiAssessmentId, assessmentId),
          eq(studentAssessment.studentId, studentId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** The attempt, locked until the transaction ends. */
  private async lockAttempt(
    tx: Tx,
    assessmentId: number,
    studentId: number,
  ): Promise<AttemptRow | null> {
    const [row] = await tx
      .select()
      .from(studentAssessment)
      .where(
        and(
          eq(studentAssessment.aiAssessmentId, assessmentId),
          eq(studentAssessment.studentId, studentId),
        ),
      )
      .limit(1)
      .for('update');
    return row ?? null;
  }

  private savedAnswers(
    db: Pick<NodePgDatabase, 'select'>,
    assessmentId: number,
    studentId: number,
  ) {
    return db
      .select({
        questionId: studentAnswers.questionId,
        selectedOption: studentAnswers.selectedOption,
        isCorrect: studentAnswers.isCorrect,
      })
      .from(studentAnswers)
      .where(
        and(
          eq(studentAnswers.studentId, studentId),
          eq(studentAnswers.aiAssessmentId, assessmentId),
        ),
      );
  }

  private async assertEnrolled(bootcampId: number, studentId: number) {
    if (!(await this.moduleContent.isEnrolled(bootcampId, studentId))) {
      throw fail(403, 'NOT_ENROLLED', 'You are not enrolled in this course.');
    }
  }
}
