import { CHAPTER_TOPIC } from 'src/db/schema/zuvy-readonly.schema';

/**
 * What a module's chapters are, and how a student did in them.
 *
 * An adaptive assessment leans on the rest of its module twice: it can only
 * be created where students have something graded to be told apart by, and a
 * student's set is chosen from their results in those graded chapters. These
 * are the rules for both, kept free of any database so they can be tested on
 * plain rows. The service that feeds them only fetches.
 */

export type ChapterType = 'quiz' | 'coding_problem' | 'assessment';

/** A chapter of a module, with what is needed to decide whether it is graded. */
export type ModuleChapter = {
  chapterId: number;
  title: string;
  topicId: number | null;
  order: number | null;
  /** Quiz chapter: the questions it holds. */
  quizIds: number[];
  /** Coding chapter: its problem. */
  codingQuestionId: number | null;
  /** Assessment chapter: what kinds of question its assessment holds. */
  assessment: {
    outsourseId: number;
    hasMcq: boolean;
    hasCoding: boolean;
    hasOpenEnded: boolean;
  } | null;
};

export type GradedChapter = ModuleChapter & { type: ChapterType };

/** A percentage to two decimals, as scores are stored everywhere else. */
export function percent(marks: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((marks / total) * 10000) / 100;
}

/**
 * The quiz ids in a chapter's `quiz_questions`.
 *
 * Zuvy stores them as an array or as a map whose values are the ids; either
 * way the values are what matter. Anything that is not a whole number is
 * dropped, and an id listed twice counts once.
 */
export function quizIdsOf(raw: unknown): number[] {
  if (raw === null || typeof raw !== 'object') return [];
  const ids = Object.values(raw as Record<string, unknown>)
    .map((value) => Number(value))
    .filter((id) => Number.isInteger(id) && id > 0);
  return [...new Set(ids)];
}

export function chapterTypeOf(topicId: number | null): ChapterType | null {
  if (topicId === CHAPTER_TOPIC.QUIZ) return 'quiz';
  if (topicId === CHAPTER_TOPIC.CODING_PROBLEM) return 'coding_problem';
  if (topicId === CHAPTER_TOPIC.ASSESSMENT) return 'assessment';
  return null;
}

/**
 * Whether a chapter produces a result a student can be graded on.
 *
 * A quiz with no questions and a coding chapter with no problem are shells,
 * and an assessment made only of open-ended questions has no score Zuvy
 * computes: its percentage is built from MCQ and coding marks alone.
 */
export function isGraded(chapter: ModuleChapter): boolean {
  const type = chapterTypeOf(chapter.topicId);
  if (type === 'quiz') return chapter.quizIds.length > 0;
  if (type === 'coding_problem') return chapter.codingQuestionId !== null;
  if (type === 'assessment') {
    return (
      !!chapter.assessment &&
      (chapter.assessment.hasMcq || chapter.assessment.hasCoding)
    );
  }
  return false;
}

/** Latest first: by position in the module, then by id. Chapters carry no date. */
export function latestFirst<
  T extends { chapterId: number; order: number | null },
>(chapters: T[]): T[] {
  return [...chapters].sort(
    (a, b) =>
      (b.order ?? -Infinity) - (a.order ?? -Infinity) ||
      b.chapterId - a.chapterId,
  );
}

/** The module's graded chapters, latest first. */
export function gradedChaptersOf(chapters: ModuleChapter[]): GradedChapter[] {
  return latestFirst(chapters.filter(isGraded)).map((chapter) => ({
    ...chapter,
    type: chapterTypeOf(chapter.topicId) as ChapterType,
  }));
}

/**
 * Whether an adaptive assessment can be created in a module, and why not.
 *
 * Either requirement is enough: a quiz or coding chapter, or an assessment
 * chapter with at least one MCQ or coding problem. Every assessment chapter
 * is reported with what it holds, so the page can name the one that does not
 * count because it "only has open-ended questions".
 */
export function eligibilityOf(chapters: ModuleChapter[]) {
  const practice = chapters.filter((c) => {
    const type = chapterTypeOf(c.topicId);
    return (type === 'quiz' || type === 'coding_problem') && isGraded(c);
  });
  const assessments = chapters.filter(
    (c) => chapterTypeOf(c.topicId) === 'assessment',
  );

  const requirements = [
    {
      key: 'quiz_or_coding_chapter' as const,
      met: practice.length > 0,
      chapters: practice.map((c) => ({
        chapterId: c.chapterId,
        title: c.title,
        type: chapterTypeOf(c.topicId),
      })),
    },
    {
      key: 'assessment_with_mcq_or_coding' as const,
      met: assessments.some(isGraded),
      chapters: assessments.map((c) => {
        const hasMcq = c.assessment?.hasMcq ?? false;
        const hasCoding = c.assessment?.hasCoding ?? false;
        return {
          chapterId: c.chapterId,
          title: c.title,
          hasMcq,
          hasCoding,
          onlyOpenEnded:
            !hasMcq && !hasCoding && (c.assessment?.hasOpenEnded ?? false),
        };
      }),
    },
  ];

  return { eligible: requirements.some((r) => r.met), requirements };
}

/**
 * A student's percentage in a quiz chapter, or null when they have not
 * answered it.
 *
 * This follows Zuvy's own quiz report (quiz-submission.helpers.ts) so the
 * two never disagree: one answer per question - the latest - marked against
 * the question's correct option as it stands now, out of every question in
 * the chapter. The `status` Zuvy stores beside each answer is not used; it
 * is written by position over an unordered query and can be wrong.
 *
 * `answers` are the student's rows for this chapter. A row with no chosen
 * option, or for a question no longer in the chapter, is ignored.
 */
export function quizPercentage(
  quizIds: number[],
  answers: Array<{
    id: number;
    mcqId: number | null;
    chosenOption: number | null;
  }>,
  variants: ReadonlyMap<
    number,
    { quizId: number | null; correctOption: number | null }
  >,
): number | null {
  const inChapter = new Set(quizIds);
  const latestByQuiz = new Map<number, { id: number; correct: boolean }>();

  for (const answer of answers) {
    if (answer.chosenOption === null || answer.mcqId === null) continue;
    const variant = variants.get(answer.mcqId);
    if (!variant || variant.quizId === null || !inChapter.has(variant.quizId)) {
      continue;
    }
    const seen = latestByQuiz.get(variant.quizId);
    if (seen && seen.id > answer.id) continue;
    latestByQuiz.set(variant.quizId, {
      id: answer.id,
      correct: answer.chosenOption === variant.correctOption,
    });
  }

  if (latestByQuiz.size === 0) return null;
  const marks = [...latestByQuiz.values()].filter((a) => a.correct).length;
  return percent(marks, inChapter.size);
}

/** What Zuvy records as a coding submission that passed every test case. */
export const CODING_ACCEPTED = 'Accepted';

/**
 * A student's percentage in a coding chapter: 100 once any submission was
 * accepted, 0 when they have submitted and none was, null when they have not
 * submitted. Zuvy records only pass or fail per submission, so there is no
 * partial mark to give.
 *
 * `statuses` are the statuses of the student's submissions to the chapter.
 */
export function codingPercentage(
  statuses: Array<string | null>,
): number | null {
  if (statuses.length === 0) return null;
  return statuses.some((s) => s === CODING_ACCEPTED) ? 100 : 0;
}

/** The rows a module's results are worked out from, as fetched. */
export type ResultRows = {
  /** Quiz-chapter answers: a chosen option, not written by an assessment. */
  quiz: Array<{
    id: number;
    userId: number | null;
    chapterId: number | null;
    mcqId: number | null;
    chosenOption: number | null;
  }>;
  variants: Array<{
    id: number;
    quizId: number | null;
    correctOption: number | null;
  }>;
  /** Coding-chapter submissions: action 'submit', not part of an assessment. */
  coding: Array<{
    userId: number | null;
    chapterId: number | null;
    status: string | null;
  }>;
  /** Assessment attempts that are active and submitted. */
  assessment: Array<{
    id: number;
    userId: number | null;
    chapterId: number | null;
    percentage: number | null;
    submitedAt: string | null;
  }>;
};

/** Each student's percentage per chapter. A missing entry is "no result". */
export type StudentResults = Map<number, Map<number, number>>;

/**
 * Every student's percentage in every graded chapter they have a result in.
 *
 * An assessment chapter takes the student's latest submitted attempt, so a
 * re-attempt replaces the score it improves on. An attempt Zuvy has not
 * scored - no percentage - is not a result.
 */
export function collectResults(
  chapters: GradedChapter[],
  rows: ResultRows,
): StudentResults {
  const results: StudentResults = new Map();
  const record = (userId: number, chapterId: number, value: number | null) => {
    if (value === null) return;
    if (!results.has(userId)) results.set(userId, new Map());
    results.get(userId)!.set(chapterId, value);
  };
  const byStudentAndChapter = <
    T extends { userId: number | null; chapterId: number | null },
  >(
    list: T[],
  ) => {
    const groups = new Map<
      string,
      { userId: number; chapterId: number; rows: T[] }
    >();
    for (const row of list) {
      if (row.userId === null || row.chapterId === null) continue;
      const userId = Number(row.userId);
      const key = `${userId}:${row.chapterId}`;
      if (!groups.has(key)) {
        groups.set(key, { userId, chapterId: row.chapterId, rows: [] });
      }
      groups.get(key)!.rows.push(row);
    }
    return [...groups.values()];
  };

  const chapterById = new Map(chapters.map((c) => [c.chapterId, c]));
  const variants = new Map(rows.variants.map((v) => [v.id, v]));

  for (const group of byStudentAndChapter(rows.quiz)) {
    const chapter = chapterById.get(group.chapterId);
    if (chapter?.type !== 'quiz') continue;
    record(
      group.userId,
      group.chapterId,
      quizPercentage(chapter.quizIds, group.rows, variants),
    );
  }

  for (const group of byStudentAndChapter(rows.coding)) {
    if (chapterById.get(group.chapterId)?.type !== 'coding_problem') continue;
    record(
      group.userId,
      group.chapterId,
      codingPercentage(group.rows.map((r) => r.status)),
    );
  }

  for (const group of byStudentAndChapter(rows.assessment)) {
    if (chapterById.get(group.chapterId)?.type !== 'assessment') continue;
    const latest = [...group.rows].sort(
      (a, b) =>
        String(b.submitedAt ?? '').localeCompare(String(a.submitedAt ?? '')) ||
        b.id - a.id,
    )[0];
    record(
      group.userId,
      group.chapterId,
      latest.percentage === null
        ? null
        : Math.round(Number(latest.percentage) * 100) / 100,
    );
  }

  return results;
}
