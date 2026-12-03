import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_DB } from 'src/db/constant';
import {
  CHAPTER_TOPIC,
  usersRO,
  zuvyAssessmentSubmissionRO,
  zuvyBootcampsRO,
  zuvyChaptersRO,
  zuvyEnrollmentsRO,
  zuvyModulesRO,
  zuvyOutsourseAssessmentsRO,
  zuvyOutsourseCodingRO,
  zuvyOutsourseOpenEndedRO,
  zuvyOutsourseQuizzesRO,
  zuvyPracticeCodeRO,
  zuvyQuizTrackingRO,
  zuvyQuizVariantsRO,
} from 'src/db/schema/zuvy-readonly.schema';
import {
  GradedChapter,
  ModuleChapter,
  ResultRows,
  StudentResults,
  collectResults,
  quizIdsOf,
} from './module-content.util';

export type ModuleInfo = {
  moduleId: number;
  name: string;
  bootcampId: number;
  orgId: number | null;
};

/**
 * Reads what a module holds and how its students have done, from Zuvy's
 * tables in the shared database.
 *
 * Read-only: nothing here inserts, changes or removes a row. It fetches and
 * hands the rows to module-content.util, where the rules are.
 */
@Injectable()
export class ModuleContentService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase) {}

  /** The module with its bootcamp and the org that owns it, or null. */
  async moduleInfo(moduleId: number): Promise<ModuleInfo | null> {
    const [row] = await this.db
      .select({
        moduleId: zuvyModulesRO.id,
        name: zuvyModulesRO.name,
        bootcampId: zuvyModulesRO.bootcampId,
        orgId: zuvyBootcampsRO.organizationId,
      })
      .from(zuvyModulesRO)
      .leftJoin(
        zuvyBootcampsRO,
        eq(zuvyBootcampsRO.id, zuvyModulesRO.bootcampId),
      )
      .where(eq(zuvyModulesRO.id, moduleId))
      .limit(1);

    if (!row || row.bootcampId === null) return null;
    return {
      moduleId: row.moduleId,
      name: row.name ?? '',
      bootcampId: row.bootcampId,
      orgId: row.orgId ?? null,
    };
  }

  /** The module's chapters in order, with what decides whether each is graded. */
  async chaptersOfModule(moduleId: number): Promise<ModuleChapter[]> {
    const rows = await this.db
      .select({
        chapterId: zuvyChaptersRO.id,
        title: zuvyChaptersRO.title,
        topicId: zuvyChaptersRO.topicId,
        order: zuvyChaptersRO.order,
        quizQuestions: zuvyChaptersRO.quizQuestions,
        codingQuestions: zuvyChaptersRO.codingQuestions,
      })
      .from(zuvyChaptersRO)
      .where(eq(zuvyChaptersRO.moduleId, moduleId))
      .orderBy(asc(zuvyChaptersRO.order), asc(zuvyChaptersRO.id));

    const assessmentChapterIds = rows
      .filter((r) => r.topicId === CHAPTER_TOPIC.ASSESSMENT)
      .map((r) => r.chapterId);
    const assessments = await this.assessmentContents(assessmentChapterIds);

    return rows.map((r) => ({
      chapterId: r.chapterId,
      title: r.title ?? '',
      topicId: r.topicId,
      order: r.order,
      quizIds:
        r.topicId === CHAPTER_TOPIC.QUIZ ? quizIdsOf(r.quizQuestions) : [],
      codingQuestionId:
        r.topicId === CHAPTER_TOPIC.CODING_PROBLEM ? r.codingQuestions : null,
      assessment: assessments.get(r.chapterId) ?? null,
    }));
  }

  /**
   * For each assessment chapter, which kinds of question its assessment has.
   *
   * The counts on the assessment row say how many of each kind are served;
   * the link tables hold the questions picked for it. Either is taken as
   * "has some", since an assessment being set up may have one before the
   * other.
   */
  private async assessmentContents(
    chapterIds: number[],
  ): Promise<Map<number, NonNullable<ModuleChapter['assessment']>>> {
    const out = new Map<number, NonNullable<ModuleChapter['assessment']>>();
    if (chapterIds.length === 0) return out;

    const assessments = await this.db
      .select({
        id: zuvyOutsourseAssessmentsRO.id,
        chapterId: zuvyOutsourseAssessmentsRO.chapterId,
        totalMcq: zuvyOutsourseAssessmentsRO.totalMcqQuestions,
        totalCoding: zuvyOutsourseAssessmentsRO.totalCodingQuestions,
      })
      .from(zuvyOutsourseAssessmentsRO)
      .where(inArray(zuvyOutsourseAssessmentsRO.chapterId, chapterIds));
    if (assessments.length === 0) return out;

    const ids = assessments.map((a) => a.id);
    const linked = async (
      table:
        | typeof zuvyOutsourseQuizzesRO
        | typeof zuvyOutsourseCodingRO
        | typeof zuvyOutsourseOpenEndedRO,
    ) => {
      const found = await this.db
        .selectDistinct({ id: table.assessmentOutsourseId })
        .from(table)
        .where(inArray(table.assessmentOutsourseId, ids));
      return new Set(found.map((f) => f.id));
    };
    const [withMcq, withCoding, withOpenEnded] = await Promise.all([
      linked(zuvyOutsourseQuizzesRO),
      linked(zuvyOutsourseCodingRO),
      linked(zuvyOutsourseOpenEndedRO),
    ]);

    for (const a of assessments) {
      if (a.chapterId === null) continue;
      out.set(a.chapterId, {
        outsourseId: a.id,
        hasMcq: (a.totalMcq ?? 0) > 0 || withMcq.has(a.id),
        hasCoding: (a.totalCoding ?? 0) > 0 || withCoding.has(a.id),
        hasOpenEnded: withOpenEnded.has(a.id),
      });
    }
    return out;
  }

  /**
   * Each student's percentage in each of `chapters`, where they have one.
   *
   * Three queries whatever the number of students or chapters: one per kind
   * of chapter, plus the quiz variants the answers refer to.
   */
  async resultsFor(
    chapters: GradedChapter[],
    studentIds: number[],
  ): Promise<StudentResults> {
    if (chapters.length === 0 || studentIds.length === 0) return new Map();

    const idsOf = (type: GradedChapter['type']) =>
      chapters.filter((c) => c.type === type).map((c) => c.chapterId);
    const quizChapterIds = idsOf('quiz');
    const codingChapterIds = idsOf('coding_problem');
    const assessmentChapterIds = idsOf('assessment');

    const [quiz, coding, assessment] = await Promise.all([
      quizChapterIds.length === 0
        ? []
        : this.db
            .select({
              id: zuvyQuizTrackingRO.id,
              userId: zuvyQuizTrackingRO.userId,
              chapterId: zuvyQuizTrackingRO.chapterId,
              mcqId: zuvyQuizTrackingRO.mcqId,
              chosenOption: zuvyQuizTrackingRO.chosenOption,
            })
            .from(zuvyQuizTrackingRO)
            .where(
              and(
                inArray(zuvyQuizTrackingRO.chapterId, quizChapterIds),
                inArray(zuvyQuizTrackingRO.userId, studentIds),
                isNull(zuvyQuizTrackingRO.assessmentSubmissionId),
                isNotNull(zuvyQuizTrackingRO.chosenOption),
              ),
            ),
      codingChapterIds.length === 0
        ? []
        : this.db
            .select({
              userId: zuvyPracticeCodeRO.userId,
              chapterId: zuvyPracticeCodeRO.chapterId,
              status: zuvyPracticeCodeRO.status,
            })
            .from(zuvyPracticeCodeRO)
            .where(
              and(
                inArray(zuvyPracticeCodeRO.chapterId, codingChapterIds),
                inArray(zuvyPracticeCodeRO.userId, studentIds),
                eq(zuvyPracticeCodeRO.action, 'submit'),
                isNull(zuvyPracticeCodeRO.submissionId),
              ),
            ),
      assessmentChapterIds.length === 0
        ? []
        : this.db
            .select({
              id: zuvyAssessmentSubmissionRO.id,
              userId: zuvyAssessmentSubmissionRO.userId,
              chapterId: zuvyOutsourseAssessmentsRO.chapterId,
              percentage: zuvyAssessmentSubmissionRO.percentage,
              submitedAt: zuvyAssessmentSubmissionRO.submitedAt,
            })
            .from(zuvyAssessmentSubmissionRO)
            .innerJoin(
              zuvyOutsourseAssessmentsRO,
              eq(
                zuvyOutsourseAssessmentsRO.id,
                zuvyAssessmentSubmissionRO.assessmentOutsourseId,
              ),
            )
            .where(
              and(
                inArray(
                  zuvyOutsourseAssessmentsRO.chapterId,
                  assessmentChapterIds,
                ),
                inArray(zuvyAssessmentSubmissionRO.userId, studentIds),
                eq(zuvyAssessmentSubmissionRO.active, true),
                isNotNull(zuvyAssessmentSubmissionRO.submitedAt),
              ),
            ),
    ]);

    const variantIds = [
      ...new Set(
        quiz.map((q) => q.mcqId).filter((id): id is number => id !== null),
      ),
    ];
    const variants =
      variantIds.length === 0
        ? []
        : await this.db
            .select({
              id: zuvyQuizVariantsRO.id,
              quizId: zuvyQuizVariantsRO.quizId,
              correctOption: zuvyQuizVariantsRO.correctOption,
            })
            .from(zuvyQuizVariantsRO)
            .where(inArray(zuvyQuizVariantsRO.id, variantIds));

    const rows: ResultRows = { quiz, variants, coding, assessment };
    return collectResults(chapters, rows);
  }

  /**
   * The students of a bootcamp: enrolled and placed in a batch, which is the
   * rule Zuvy's own reports use.
   */
  async studentsOfBootcamp(
    bootcampId: number,
  ): Promise<Array<{ id: number; name: string; email: string | null }>> {
    const rows = await this.db
      .select({
        id: usersRO.id,
        name: usersRO.name,
        email: usersRO.email,
      })
      .from(zuvyEnrollmentsRO)
      .innerJoin(usersRO, eq(usersRO.id, zuvyEnrollmentsRO.userId))
      .where(
        and(
          eq(zuvyEnrollmentsRO.bootcampId, bootcampId),
          isNotNull(zuvyEnrollmentsRO.batchId),
        ),
      )
      .orderBy(asc(usersRO.name), asc(usersRO.id));

    return rows.map((r) => ({
      id: Number(r.id),
      name: r.name ?? '',
      email: r.email ?? null,
    }));
  }

  /** Whether a student is one of the bootcamp's students. */
  async isEnrolled(bootcampId: number, studentId: number): Promise<boolean> {
    const [row] = await this.db
      .select({ id: zuvyEnrollmentsRO.id })
      .from(zuvyEnrollmentsRO)
      .where(
        and(
          eq(zuvyEnrollmentsRO.bootcampId, bootcampId),
          eq(zuvyEnrollmentsRO.userId, studentId),
          isNotNull(zuvyEnrollmentsRO.batchId),
        ),
      )
      .limit(1);
    return !!row;
  }
}
