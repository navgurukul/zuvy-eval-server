import { AiAssessmentService } from './ai-assessment.service';
import { orderForStudent } from './student-question-order.util';

/**
 * Two students at the same level get the same set, and every set shares its
 * common questions, so students sitting together saw the same question at the
 * same number. Each student now gets their own order of the same questions.
 *
 * No database runs here: selects are answered in the order the service makes
 * them.
 */

const ids = (n: number, start = 1) =>
  Array.from({ length: n }, (_, i) => ({ questionId: start + i }));
const orderOf = (items: Array<{ questionId: number }>) =>
  items.map((q) => q.questionId);

describe('orderForStudent', () => {
  it('keeps exactly the same questions', () => {
    const set = ids(20);
    const ordered = orderForStudent(set, 7, 501);
    expect([...orderOf(ordered)].sort((a, b) => a - b)).toEqual(orderOf(set));
  });

  it('gives a student the same order every time, so a reload moves nothing', () => {
    expect(orderOf(orderForStudent(ids(20), 7, 501))).toEqual(
      orderOf(orderForStudent(ids(20), 7, 501)),
    );
    // The id may arrive as a string from the token; the order is the same.
    expect(orderOf(orderForStudent(ids(20), 7, '501'))).toEqual(
      orderOf(orderForStudent(ids(20), 7, 501)),
    );
  });

  it('gives two students in the same set different orders', () => {
    const a = orderOf(orderForStudent(ids(20), 7, 501));
    const b = orderOf(orderForStudent(ids(20), 7, 502));
    expect(a).not.toEqual(b);
    // Not merely a rotation or a swap: most positions differ.
    const same = a.filter((id, i) => id === b[i]).length;
    expect(same).toBeLessThan(5);
  });

  it('gives the same student a different order in a different assessment', () => {
    expect(orderOf(orderForStudent(ids(20), 7, 501))).not.toEqual(
      orderOf(orderForStudent(ids(20), 8, 501)),
    );
  });

  it('spreads questions across positions over a class', () => {
    // Over 300 students, almost every question should open the test for
    // someone; a weak mix would keep the same few at the front.
    const firsts = new Set<number>();
    for (let student = 1; student <= 300; student++) {
      firsts.add(orderForStudent(ids(20), 7, student)[0].questionId);
    }
    expect(firsts.size).toBeGreaterThanOrEqual(18);
  });

  it('orders a subset as it orders the whole set', () => {
    // The results page orders only the questions the student answered.
    const whole = orderOf(orderForStudent(ids(20), 7, 501));
    const subset = ids(20).filter((q) => q.questionId % 3 !== 0);
    expect(orderOf(orderForStudent(subset, 7, 501))).toEqual(
      whole.filter((id) => id % 3 !== 0),
    );
  });
});

function chain(result: unknown[]) {
  const c: Record<string, unknown> = {};
  for (const step of ['from', 'innerJoin', 'where', 'limit', 'orderBy']) {
    c[step] = () => c;
  }
  c.then = (
    resolve: (v: unknown[]) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return c;
}

function buildService(answers: unknown[][]) {
  const db = { select: () => chain(answers.shift() ?? []) };
  return new AiAssessmentService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    db as never,
  );
}

/** A set's questions as the database returns them: by position. */
const setRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    questionId: 100 + i,
    position: i + 1,
    question: `wug ${i}`,
    options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
    difficulty: 'easy',
    topic: 'blint',
    language: 'English',
  }));

const assignment = {
  studentStatus: 0,
  questionSetId: 31,
  assessmentStatus: 'published',
  startDatetime: null,
};

describe('a student fetching their questions', () => {
  it("returns the set's questions in the student's own order, numbered 1 to n", async () => {
    const service = buildService([[assignment], setRows(12)]);

    const result = await service.getStudentQuestions(501, 7);

    expect(orderOf(result.questions)).toEqual(
      orderOf(orderForStudent(setRows(12), 7, 501)),
    );
    expect(orderOf(result.questions)).not.toEqual(orderOf(setRows(12)));
    expect(result.questions.map((q) => q.position)).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
  });

  it('keeps every field the client reads, unchanged', async () => {
    const service = buildService([[assignment], setRows(12)]);

    const result = await service.getStudentQuestions(501, 7);

    expect(Object.keys(result).sort()).toEqual(
      ['aiAssessmentId', 'questionSetId', 'questions', 'studentStatus'].sort(),
    );
    const byId = new Map(setRows(12).map((r) => [r.questionId, r]));
    for (const q of result.questions) {
      const { position: _p, ...rest } = q;
      const { position: _o, ...original } = byId.get(q.questionId)!;
      expect(rest).toEqual(original);
    }
  });

  it('gives two students in the same set the same questions in different orders', async () => {
    const a = await buildService([
      [assignment],
      setRows(12),
    ]).getStudentQuestions(501, 7);
    const b = await buildService([
      [assignment],
      setRows(12),
    ]).getStudentQuestions(502, 7);

    expect([...orderOf(a.questions)].sort()).toEqual(
      [...orderOf(b.questions)].sort(),
    );
    expect(orderOf(a.questions)).not.toEqual(orderOf(b.questions));
  });
});

describe('a student reading their result', () => {
  it('lists the questions in the order the student saw them, scored by id', async () => {
    const rows = setRows(12);
    const answers = rows.map((r) => ({
      questionId: r.questionId,
      selectedOption: r.questionId % 2 === 0 ? 1 : 2,
    }));
    const service = buildService([
      [{ status: 1, questionSetId: 31 }],
      answers,
      rows.map((r) => ({ id: r.questionId, correctOption: 1 })),
      rows.map((r) => ({ questionId: r.questionId, position: r.position })),
      [{ grade: 'C', meaning: null, hardship: null }],
    ]);

    const result = await service.getSubmitScoreResult(501, 7);

    expect(orderOf(result.questions)).toEqual(
      orderOf(orderForStudent(rows, 7, 501)),
    );
    // Even ids chose option 1, the correct one: six of twelve.
    expect(result.score).toBe(6);
    for (const q of result.questions) {
      expect(q.isCorrect).toBe(q.questionId % 2 === 0);
    }
  });
});
