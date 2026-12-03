/**
 * The order one student sees their set's questions in.
 *
 * Every student at a level gets the same set, and every set shares its common
 * questions, so with one fixed order students sitting together saw the same
 * question at the same number. Each student now gets their own order.
 *
 * The order is derived from the ids, not drawn at random, so it is the same
 * every time that student asks: a page reload mid-attempt does not move the
 * questions they have answered, and the results page lists the questions in
 * the order the student saw them. Answers are matched to questions by id, so
 * the order has no effect on the score.
 */

/** 32-bit FNV-1a, finished with murmur3's mixer so neighbouring ids spread out. */
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Sorts `items` into this student's order for this assessment.
 *
 * Each question's place depends only on the assessment, the student and the
 * question, so any subset - the answers a student submitted, say - comes out
 * in the same relative order as the whole set. Ties, which a 32-bit key makes
 * vanishingly rare, keep the order the items arrived in.
 */
export function orderForStudent<T extends { questionId: number }>(
  items: T[],
  aiAssessmentId: number | string,
  studentId: number | string,
): T[] {
  const prefix = `${aiAssessmentId}:${studentId}:`;
  return items
    .map((item, index) => ({
      item,
      index,
      key: hash32(prefix + item.questionId),
    }))
    .sort((a, b) => a.key - b.key || a.index - b.index)
    .map((entry) => entry.item);
}
