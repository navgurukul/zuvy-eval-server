import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import { DRIZZLE_DB } from 'src/db/constant';
import { aiAssessment } from 'src/db/schema/ai-assessment';
import { aiAssessmentViolations } from 'src/db/schema/assessmentViolation';
import { levels } from 'src/db/schema/level';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { usersRO } from 'src/db/schema/zuvy-readonly.schema';
import { AdaptiveAccessService, Caller } from './adaptive-access.service';
import { AttemptService } from './attempt.service';
import { averageOf, levelCodeFor } from './attempt.util';
import { fail } from './errors';
import { ModuleContentService } from './module-content.service';
import { ChapterType, gradedChaptersOf, percent } from './module-content.util';

/** One thing a module grade came from. */
export type GradeSource = {
  type: ChapterType | 'adaptive_assessment';
  title: string;
  percentage: number;
  chapterId?: number;
  assessmentId?: number;
  /** An adaptive assessment that has since been deleted. */
  deleted?: boolean;
};

/** How a deleted assessment is named to a student, who never saw its title go. */
const REMOVED_ASSESSMENT = 'an earlier assessment';

/**
 * What staff and students are shown about results: a module's grades, one
 * assessment's submissions, and a single attempt with its proctoring log.
 *
 * A module grade is the plain average of a student's percentage in every
 * graded item of the module they have a result in - its quiz, coding and
 * assessment chapters and its adaptive assessments. A deleted assessment is
 * still an item: "A student's grade ... stays even when an assessment it
 * came from is deleted."
 */
@Injectable()
export class ReportsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly access: AdaptiveAccessService,
    private readonly moduleContent: ModuleContentService,
    private readonly attempts: AttemptService,
  ) {}

  // ─── Module grades ───────────────────────────────────────────────────

  async moduleGrades(moduleId: number, caller: Caller) {
    const module = await this.access.moduleFor(moduleId, caller);
    const students = await this.moduleContent.studentsOfBootcamp(
      module.bootcampId,
    );
    const [sources, bands] = await Promise.all([
      this.gradeSources(
        moduleId,
        students.map((s) => s.id),
      ),
      this.bands(),
    ]);

    return {
      moduleId: module.moduleId,
      moduleName: module.name,
      students: students.map((student) => {
        const gradedFrom = sources.get(student.id) ?? [];
        const grade = averageOf(gradedFrom.map((s) => s.percentage));
        return {
          studentId: student.id,
          name: student.name,
          email: student.email,
          grade,
          levelCode: levelCodeFor(bands, grade),
          noResults: grade === null,
          gradedFrom,
        };
      }),
    };
  }

  /**
   * A student's own grade in a module. It names its sources but not a level
   * or a set, and a deleted assessment only as "an earlier assessment".
   */
  async studentGrade(moduleId: number, studentId: number) {
    const module = await this.moduleContent.moduleInfo(moduleId);
    if (!module) {
      throw fail(404, 'MODULE_NOT_FOUND', 'That module does not exist.');
    }
    if (!(await this.moduleContent.isEnrolled(module.bootcampId, studentId))) {
      throw fail(403, 'NOT_ENROLLED', 'You are not enrolled in this course.');
    }

    const sources =
      (await this.gradeSources(moduleId, [studentId])).get(studentId) ?? [];
    return {
      moduleId,
      grade: averageOf(sources.map((s) => s.percentage)),
      sources: [
        ...new Set(
          sources.map((s) => (s.deleted ? REMOVED_ASSESSMENT : s.title)),
        ),
      ],
      assessmentRemoved: sources.some((s) => s.deleted),
    };
  }

  /**
   * For each student, everything their module grade comes from: chapters in
   * the module's order, then adaptive assessments in the order they were
   * made.
   */
  private async gradeSources(
    moduleId: number,
    studentIds: number[],
  ): Promise<Map<number, GradeSource[]>> {
    const out = new Map<number, GradeSource[]>();
    if (studentIds.length === 0) return out;

    // Only submitted attempts count, so attempts whose time has run out are
    // closed first rather than left out until someone opens a report.
    await this.attempts.closeExpiredInModule(moduleId);

    const chapters = gradedChaptersOf(
      await this.moduleContent.chaptersOfModule(moduleId),
    ).reverse();
    const [results, attempts] = await Promise.all([
      this.moduleContent.resultsFor(chapters, studentIds),
      this.db
        .select({
          studentId: studentAssessment.studentId,
          assessmentId: aiAssessment.id,
          title: aiAssessment.title,
          deletedAt: aiAssessment.deletedAt,
          percentage: studentAssessment.percentage,
        })
        .from(studentAssessment)
        .innerJoin(
          aiAssessment,
          eq(aiAssessment.id, studentAssessment.aiAssessmentId),
        )
        .where(
          and(
            eq(aiAssessment.moduleId, moduleId),
            eq(studentAssessment.status, 1),
            inArray(studentAssessment.studentId, studentIds),
          ),
        )
        .orderBy(asc(aiAssessment.id)),
    ]);
    const unscored = await this.percentagesFromAnswers(
      attempts.filter((a) => a.percentage === null),
    );

    const add = (studentId: number, source: GradeSource) => {
      if (!out.has(studentId)) out.set(studentId, []);
      out.get(studentId)!.push(source);
    };
    for (const studentId of studentIds) {
      const mine = results.get(studentId);
      for (const chapter of chapters) {
        const percentage = mine?.get(chapter.chapterId);
        if (percentage === undefined) continue;
        add(studentId, {
          type: chapter.type,
          title: chapter.title,
          chapterId: chapter.chapterId,
          percentage,
        });
      }
    }
    for (const attempt of attempts) {
      const percentage =
        attempt.percentage !== null
          ? Number(attempt.percentage)
          : unscored.get(`${attempt.studentId}:${attempt.assessmentId}`);
      if (percentage === undefined) continue;
      add(attempt.studentId, {
        type: 'adaptive_assessment',
        title: attempt.title,
        assessmentId: attempt.assessmentId,
        percentage,
        deleted: attempt.deletedAt !== null,
      });
    }
    return out;
  }

  /**
   * Percentages for attempts that carry none: those submitted before
   * attempts stored their own result. Worked out from the answers kept for
   * them, so earlier results still count toward a module grade.
   */
  private async percentagesFromAnswers(
    attempts: Array<{ studentId: number; assessmentId: number }>,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (attempts.length === 0) return out;

    const rows = await this.db
      .select({
        studentId: studentAnswers.studentId,
        assessmentId: studentAnswers.aiAssessmentId,
        correct: sql<number>`sum(${studentAnswers.isCorrect})::int`,
        total: sql<number>`count(*)::int`,
      })
      .from(studentAnswers)
      .where(
        and(
          inArray(studentAnswers.studentId, [
            ...new Set(attempts.map((a) => a.studentId)),
          ]),
          inArray(studentAnswers.aiAssessmentId, [
            ...new Set(attempts.map((a) => a.assessmentId)),
          ]),
        ),
      )
      .groupBy(studentAnswers.studentId, studentAnswers.aiAssessmentId);
    for (const row of rows) {
      if (Number(row.total) === 0) continue;
      out.set(
        `${row.studentId}:${row.assessmentId}`,
        percent(Number(row.correct), Number(row.total)),
      );
    }
    return out;
  }

  // ─── Submissions ─────────────────────────────────────────────────────

  /** Every student of the bootcamp, with their attempt at the assessment if any. */
  async submissions(assessmentId: number, caller: Caller) {
    const assessment = await this.access.assessmentFor(assessmentId, caller);
    await this.attempts.closeExpired(assessment);

    const [students, rows, sets] = await Promise.all([
      this.moduleContent.studentsOfBootcamp(assessment.bootcampId),
      this.db
        .select()
        .from(studentAssessment)
        .where(eq(studentAssessment.aiAssessmentId, assessment.id)),
      this.setsOf(assessment.id),
    ]);
    const attemptOf = new Map(rows.map((r) => [r.studentId, r]));

    return {
      assessmentId: assessment.id,
      title: assessment.title,
      passingPercentage: assessment.passingPercentage,
      submissions: students.map((student) => {
        const attempt = attemptOf.get(student.id);
        return {
          studentId: student.id,
          name: student.name,
          email: student.email,
          status:
            attempt?.status === 1
              ? 'submitted'
              : attempt?.startedAt
                ? 'in_progress'
                : 'not_started',
          set: sets.get(attempt?.questionSetId ?? -1) ?? null,
          score: attempt?.score ?? null,
          totalQuestions: attempt?.totalQuestions ?? null,
          percentage:
            attempt?.percentage == null ? null : Number(attempt.percentage),
          passed: attempt?.passed ?? null,
          startedAt: attempt?.startedAt ?? null,
          submittedAt: attempt?.submittedAt ?? null,
          submissionType: attempt?.submissionType ?? null,
          violationCount: attempt?.violationCount ?? 0,
        };
      }),
    };
  }

  /** One student's attempt, with every violation in the order it happened. */
  async submission(assessmentId: number, studentId: number, caller: Caller) {
    const assessment = await this.access.assessmentFor(assessmentId, caller);
    await this.attempts.closeExpired(assessment);

    const [attempt] = await this.db
      .select()
      .from(studentAssessment)
      .where(
        and(
          eq(studentAssessment.aiAssessmentId, assessment.id),
          eq(studentAssessment.studentId, studentId),
        ),
      )
      .limit(1);
    if (!attempt || (!attempt.startedAt && attempt.status !== 1)) {
      throw fail(
        404,
        'ATTEMPT_NOT_FOUND',
        'This student has not started the assessment.',
      );
    }

    const [[student], violations, sets] = await Promise.all([
      this.db
        .select({ id: usersRO.id, name: usersRO.name, email: usersRO.email })
        .from(usersRO)
        .where(eq(usersRO.id, studentId))
        .limit(1),
      this.db
        .select({
          sequence: aiAssessmentViolations.sequence,
          type: aiAssessmentViolations.type,
          action: aiAssessmentViolations.action,
          occurredAt: aiAssessmentViolations.occurredAt,
        })
        .from(aiAssessmentViolations)
        .where(eq(aiAssessmentViolations.studentAssessmentId, attempt.id))
        .orderBy(asc(aiAssessmentViolations.sequence)),
      this.setsOf(assessment.id),
    ]);

    return {
      student: {
        id: studentId,
        name: student?.name ?? '',
        email: student?.email ?? null,
      },
      assessment: { id: assessment.id, title: assessment.title },
      set: sets.get(attempt.questionSetId ?? -1) ?? null,
      status: attempt.status === 1 ? 'submitted' : 'in_progress',
      score: attempt.score,
      totalQuestions: attempt.totalQuestions,
      percentage:
        attempt.percentage === null ? null : Number(attempt.percentage),
      passed: attempt.passed,
      passingPercentage: assessment.passingPercentage,
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt,
      submissionType: attempt.submissionType,
      violationLimit: assessment.maxViolations,
      // Each row carries the limit too: "Tab switch detected - 1 of 3".
      violations: violations.map((violation) => ({
        ...violation,
        limit: assessment.maxViolations,
      })),
    };
  }

  // ─── Shared ──────────────────────────────────────────────────────────

  private async setsOf(
    assessmentId: number,
  ): Promise<Map<number, { id: number; levelCode: string | null }>> {
    const rows = await this.db
      .select({
        id: aiAssessmentQuestionSets.id,
        levelCode: aiAssessmentQuestionSets.levelCode,
      })
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, assessmentId));
    return new Map(rows.map((r) => [r.id, r]));
  }

  private bands() {
    return this.db
      .select({
        grade: levels.grade,
        scoreMin: levels.scoreMin,
        scoreMax: levels.scoreMax,
      })
      .from(levels);
  }
}
