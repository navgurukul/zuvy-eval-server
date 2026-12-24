/**
 * Scoring a submitted assessment against the set the student was given.
 *
 * submit-score used to score whatever questions the client sent: only those,
 * whichever they were. Sending one question answered correctly scored 100%,
 * and the level that score earned decided the set the student got next time.
 * The student's own set is now the test: every question in it counts, one not
 * sent counts as unanswered, and a question from outside it is ignored.
 */

/** How long after an assessment's end a submission is still taken. */
export const LATE_SUBMISSION_GRACE_MS = 5 * 60 * 1000;

/**
 * Whether an assessment with this end time no longer takes submissions.
 *
 * The grace covers a submit sent as the timer runs out and still in flight
 * when the end passes, and a student's clock running a little behind. An
 * assessment with no end is never closed.
 */
export function submissionsClosed(
  endDatetime: string | Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!endDatetime) return false;
  const end = new Date(endDatetime).getTime();
  if (Number.isNaN(end)) return false;
  return now.getTime() > end + LATE_SUBMISSION_GRACE_MS;
}

/** A chosen option as a positive integer, or null for no answer. */
function asOption(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

export type ScoredQuestion = {
  questionId: number;
  correctOption: number | null;
  selectedOption: number | null;
  isCorrect: boolean;
};

/**
 * Scores `submitted` against the student's set.
 *
 * The questions come back in the order the client sent them - what the
 * response always followed - and any of the set the client left out come
 * after, in the set's order. A question sent twice counts once, as first sent.
 */
export function scoreSubmission(
  setQuestions: Array<{ questionId: number; correctOption: number | null }>,
  submitted: unknown,
) {
  const inSet = new Map(setQuestions.map((q) => [q.questionId, q]));
  const chosen = new Map<number, number | null>();
  const ignoredQuestionIds: unknown[] = [];

  for (const item of Array.isArray(submitted) ? submitted : []) {
    const raw = (item as { questionId?: unknown } | null)?.questionId;
    const id = Number(raw);
    if (!inSet.has(id)) {
      ignoredQuestionIds.push(raw);
      continue;
    }
    if (chosen.has(id)) continue;
    chosen.set(
      id,
      asOption(
        (item as { correctOptionSelectedByStudents?: unknown })
          .correctOptionSelectedByStudents,
      ),
    );
  }

  const order = [
    ...chosen.keys(),
    ...setQuestions.map((q) => q.questionId).filter((id) => !chosen.has(id)),
  ];

  let score = 0;
  const questions: ScoredQuestion[] = order.map((questionId) => {
    const correctOption = inSet.get(questionId)?.correctOption ?? null;
    const selectedOption = chosen.get(questionId) ?? null;
    const isCorrect =
      selectedOption !== null &&
      correctOption !== null &&
      selectedOption === correctOption;
    if (isCorrect) score++;
    return { questionId, correctOption, selectedOption, isCorrect };
  });

  const totalQuestions = questions.length;
  const percentage =
    totalQuestions > 0
      ? Math.round((score / totalQuestions) * 100 * 100) / 100
      : 0;

  return { score, totalQuestions, percentage, questions, ignoredQuestionIds };
}
