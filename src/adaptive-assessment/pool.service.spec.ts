import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import { aiAssessmentQuestions } from 'src/ai-assessment/ai-assessment.questions.schema';
import { aiAssessment } from 'src/db/schema/ai-assessment';
import { AssessmentRow } from './adaptive-access.service';
import { AdaptiveError } from './errors';
import { PoolService } from './pool.service';
import { fakeDb, written } from './testing/fake-db';

/**
 * The pool service is the wiring between the bank and the two pure pieces
 * that do the thinking (pool-plan.util, pool-builder.util). These tests are
 * about the wiring: what is fetched, what is refused, what is stored.
 */

const ORG = 4;

/** One topic, five questions a set: 2 easy, 2 medium, 1 hard. */
const TABLE = [{ topicId: 1, topicName: 'Wug', easy: 2, medium: 2, hard: 1 }];

const assessment = (over: Record<string, unknown> = {}) =>
  ({
    id: 15,
    moduleId: 896,
    bootcampId: 1040,
    isBaseline: false,
    totalNumberOfQuestions: 5,
    questionDistribution: TABLE,
    levelSignal: [{ chapterId: 6688, weightage: 100 }],
    wizardStep: 2,
    poolStatus: 'not_built',
    ...over,
  }) as unknown as AssessmentRow;

/** Bank rows for one difficulty of the topic, ids rising from `from`. */
const bank = (difficulty: string, count: number, from: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: from + i,
    topicKey: 'wug',
    difficulty,
    levelId: null,
  }));

/**
 * Six sets of five share 2 questions and own 3 each: 20 in the pool, which
 * by difficulty is 7 easy, 7 medium and 6 hard.
 */
const ENOUGH_FOR_SIX = [
  ...bank('easy', 7, 100),
  ...bank('medium', 7, 200),
  ...bank('hard', 6, 300),
];
/** A Baseline has one set, so the pool is the set: 2, 2 and 1. */
const ENOUGH_FOR_ONE = [
  ...bank('easy', 2, 100),
  ...bank('medium', 2, 200),
  ...bank('hard', 1, 300),
];

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => (e instanceof AdaptiveError ? e.code : `not coded: ${e}`),
  );

function build(answers: unknown[][]) {
  const { db, log } = fakeDb(answers);
  const real = new PoolService(db as never);
  // build() runs inside the transaction of whoever calls it. Here that is
  // the stand-in database itself, so the tests call it without one.
  const service = Object.assign(Object.create(real) as PoolService, {
    build: (row: AssessmentRow, orgId: number) =>
      real.build(db as never, row, orgId),
  }) as unknown as Omit<PoolService, 'build'> & {
    build(row: AssessmentRow, orgId: number): ReturnType<PoolService['build']>;
  };
  return { service, log };
}

describe('resolving topics', () => {
  it('returns the org topics in the order asked for', async () => {
    const { service } = build([
      [
        { id: 2, name: 'Lorp' },
        { id: 1, name: 'Wug' },
      ],
    ]);

    expect(await service.resolveTopics(ORG, [1, 2])).toEqual([
      { topicId: 1, topicName: 'Wug' },
      { topicId: 2, topicName: 'Lorp' },
    ]);
  });

  it('refuses a topic listed twice, before asking the database', async () => {
    const { service, log } = build([]);

    expect(await codeOf(service.resolveTopics(ORG, [1, 1]))).toBe(
      'TOPIC_REPEATED',
    );
    expect(log.executed).toBe(0);
  });

  it('refuses a topic that is not in the org list, and names it', async () => {
    const { service } = build([[{ id: 1, name: 'Wug' }]]);

    const error = await service.resolveTopics(ORG, [1, 77]).catch((e) => e);

    expect(error).toBeInstanceOf(AdaptiveError);
    expect(error.code).toBe('TOPIC_NOT_FOUND');
    expect(error.getResponse().details).toEqual({ topicIds: [77] });
  });

  it('refuses two topics of one name, which are one pile of questions asked for twice', async () => {
    const { service } = build([
      [
        { id: 3, name: 'Async Iterators' },
        { id: 9, name: 'async  iterators ' },
      ],
    ]);

    const error = await service.resolveTopics(ORG, [3, 9]).catch((e) => e);

    expect(error.code).toBe('TOPIC_REPEATED');
    expect(error.getStatus()).toBe(400);
    expect(error.message).toContain('Topics 3 and 9 are both named');
    expect(error.getResponse().details).toEqual({ topicIds: [3, 9] });
  });
});

describe('what the bank holds', () => {
  it('counts by topic and difficulty, whatever the spelling of the topic', async () => {
    const { service } = build([
      [
        { topicKey: 'wug', difficulty: 'easy', count: 4 },
        { topicKey: 'wug', difficulty: 'hard', count: 1 },
        // A difficulty the wizard has no column for is not counted.
        { topicKey: 'wug', difficulty: 'expert', count: 9 },
      ],
    ]);

    const result = await service.availability(ORG, [
      { topicId: 1, topicName: '  WUG ' },
      { topicId: 2, topicName: 'Lorp' },
    ]);

    expect(result).toEqual([
      { topicId: 1, topicName: '  WUG ', easy: 4, medium: 0, hard: 1 },
      { topicId: 2, topicName: 'Lorp', easy: 0, medium: 0, hard: 0 },
    ]);
  });
});

describe('checking a table against the bank', () => {
  const HAS = [
    { topicKey: 'wug', difficulty: 'easy', count: 7 },
    { topicKey: 'wug', difficulty: 'medium', count: 3 },
    { topicKey: 'wug', difficulty: 'hard', count: 6 },
  ];

  it('needs six sets worth for an assessment after the Baseline', async () => {
    const { service } = build([HAS]);

    const check = await service.check(assessment(), ORG, TABLE);

    expect(check).toMatchObject({
      sets: 6,
      questionsPerSet: 5,
      common: 2,
      unique: 3,
      poolSize: 20,
      totalShort: 4,
      canBuild: false,
    });
    expect(check.topics[0].cells).toEqual({
      easy: { perSet: 2, needs: 7, has: 7, short: 0 },
      medium: { perSet: 2, needs: 7, has: 3, short: 4 },
      hard: { perSet: 1, needs: 6, has: 6, short: 0 },
    });
    // What "Generate missing questions" is filled in with.
    expect(JSON.stringify(check.generationPrefill)).toContain('4');
  });

  it('needs only the one set for a Baseline', async () => {
    const { service } = build([HAS]);

    const check = await service.check(
      assessment({ isBaseline: true }),
      ORG,
      TABLE,
    );

    expect(check).toMatchObject({
      sets: 1,
      common: 0,
      unique: 5,
      poolSize: 5,
      totalShort: 0,
      canBuild: true,
    });
    expect(check.topics[0].cells.medium).toEqual({
      perSet: 2,
      needs: 2,
      has: 3,
      short: 0,
    });
  });
});

describe('building the pool', () => {
  it('is refused with no table saved', async () => {
    const { service } = build([]);

    expect(
      await codeOf(
        service.build(assessment({ questionDistribution: null }), ORG),
      ),
    ).toBe('DISTRIBUTION_MISSING');
  });

  it('is refused when the table does not add up to the set size', async () => {
    const { service } = build([]);

    expect(
      await codeOf(
        service.build(assessment({ totalNumberOfQuestions: 6 }), ORG),
      ),
    ).toBe('DISTRIBUTION_TOTAL_MISMATCH');
  });

  it('builds with no level signal: no other chapter has to count', async () => {
    const without = { levelSignal: null };

    const six = await build([ENOUGH_FOR_SIX, [], []]).service.build(
      assessment(without),
      ORG,
    );
    const one = await build([ENOUGH_FOR_ONE, [], []]).service.build(
      assessment({ ...without, isBaseline: true }),
      ORG,
    );

    expect(six.sets.map((s) => s.levelCode)).toEqual([
      'A+',
      'A',
      'B',
      'C',
      'D',
      'E',
    ]);
    expect(one.sets).toHaveLength(1);
  });

  it('stores nothing when the bank is short, and says what is missing', async () => {
    const { service, log } = build([ENOUGH_FOR_SIX.slice(0, 18), []]);

    const error = await service.build(assessment(), ORG).catch((e) => e);

    expect(error.code).toBe('POOL_SHORT');
    expect(error.getResponse().details.totalShort).toBe(2);
    expect(log.inserts).toHaveLength(0);
    expect(log.updates).toHaveLength(0);
    expect(log.deletes).toHaveLength(0);
  });

  it('builds six sets, A+ to E, that share the common questions', async () => {
    const { service, log } = build([ENOUGH_FOR_SIX, [], []]);

    const result = await service.build(assessment(), ORG);

    expect(written(log.inserts, aiAssessmentQuestionSets)[0]).toMatchObject([
      { setIndex: 1, levelCode: 'A+' },
      { setIndex: 2, levelCode: 'A' },
      { setIndex: 3, levelCode: 'B' },
      { setIndex: 4, levelCode: 'C' },
      { setIndex: 5, levelCode: 'D' },
      { setIndex: 6, levelCode: 'E' },
    ]);
    expect(result.sets.map((s) => s.levelCode)).toEqual([
      'A+',
      'A',
      'B',
      'C',
      'D',
      'E',
    ]);

    const rows: Array<{
      questionSetId: number;
      questionId: number;
      isCommon: boolean;
    }> = written(log.inserts, aiAssessmentQuestions)[0];
    expect(rows).toHaveLength(30);
    const setIds = result.sets.map((s) => s.id);
    const commonOf = (setId: number) =>
      rows
        .filter((r) => r.questionSetId === setId && r.isCommon)
        .map((r) => r.questionId)
        .sort();
    for (const setId of setIds) {
      expect(rows.filter((r) => r.questionSetId === setId)).toHaveLength(5);
      expect(commonOf(setId)).toEqual(commonOf(setIds[0]));
      expect(commonOf(setId)).toHaveLength(2);
    }
    // A question that is not common is in one set only.
    const own = rows.filter((r) => !r.isCommon).map((r) => r.questionId);
    expect(new Set(own).size).toBe(own.length);

    expect(result.steps).toEqual([
      { key: 'common_picked', done: true, count: 2 },
      { key: 'unique_assigned', done: true, perSet: 3 },
      {
        key: 'mix_checked',
        done: true,
        mixPerSet: { easy: 2, medium: 2, hard: 1 },
      },
    ]);
  });

  it('builds a Baseline as one set with no level', async () => {
    const { service, log } = build([ENOUGH_FOR_ONE, [], []]);

    const result = await service.build(assessment({ isBaseline: true }), ORG);

    expect(written(log.inserts, aiAssessmentQuestionSets)[0]).toMatchObject([
      { setIndex: 1, levelCode: null, label: 'BASELINE' },
    ]);
    expect(result.sets).toHaveLength(1);
    const rows = written(log.inserts, aiAssessmentQuestions)[0];
    expect(rows).toHaveLength(5);
    expect(rows.every((r: { isCommon: boolean }) => !r.isCommon)).toBe(true);
  });

  it('marks the pool built and moves the wizard on to review', async () => {
    const { service, log } = build([ENOUGH_FOR_SIX, [], []]);

    await service.build(assessment(), ORG);

    expect(written(log.updates, aiAssessment)[0]).toMatchObject({
      poolStatus: 'built',
      wizardStep: 4,
    });
  });

  it('never moves the wizard back', async () => {
    const { service, log } = build([ENOUGH_FOR_SIX, [], []]);

    await service.build(assessment({ wizardStep: 6 }), ORG);

    expect(written(log.updates, aiAssessment)[0].wizardStep).toBe(6);
  });

  it('replaces the sets of an earlier build', async () => {
    const { service, log } = build([
      ENOUGH_FOR_SIX,
      [],
      [{ id: 31 }, { id: 32 }],
    ]);

    await service.build(assessment(), ORG);

    expect(log.deletes).toEqual([
      aiAssessmentQuestions,
      aiAssessmentQuestionSets,
    ]);
  });

  it('prefers questions no other assessment of the module uses', async () => {
    // Nine easy questions where seven are needed; the two lowest ids are
    // taken by another assessment, and are the two left out.
    const easy = bank('easy', 9, 100);
    const { service, log } = build([
      [...easy, ...bank('medium', 7, 200), ...bank('hard', 6, 300)],
      [{ questionId: 100 }, { questionId: 101 }],
      [],
    ]);

    await service.build(assessment(), ORG);

    const used = new Set(
      written(log.inserts, aiAssessmentQuestions)[0].map(
        (r: { questionId: number }) => r.questionId,
      ),
    );
    expect(used.has(100)).toBe(false);
    expect(used.has(101)).toBe(false);
    expect(used.has(108)).toBe(true);
  });

  it('takes its turn in the module before choosing questions', async () => {
    const { service, log } = build([ENOUGH_FOR_SIX, [], []]);

    await service.build(assessment(), ORG);

    expect(log.executed).toBe(1);
  });
});

describe('reviewing the sets', () => {
  it('is refused until the pool is built, and after it has gone stale', async () => {
    const { service } = build([]);

    expect(await codeOf(service.review(assessment()))).toBe('POOL_NOT_BUILT');
    expect(
      await codeOf(service.review(assessment({ poolStatus: 'stale' }))),
    ).toBe('POOL_NOT_BUILT');
  });

  it('splits each set into common and its own, with the answer in words', async () => {
    const row = (
      setId: number,
      levelCode: string,
      position: number,
      isCommon: boolean,
      questionId: number,
      difficulty: string,
    ) => ({
      setId,
      setIndex: setId - 60,
      levelCode,
      position,
      isCommon,
      questionId,
      question: `wug ${questionId}`,
      topicName: 'Wug',
      difficulty,
      options: { '1': 'blint', '2': 'lorp' },
      correctOption: 2,
    });
    const { service } = build([
      [
        row(61, 'A+', 1, true, 100, 'Easy'),
        row(61, 'A+', 2, false, 201, 'medium'),
        row(62, 'A', 1, true, 100, 'Easy'),
        row(62, 'A', 2, false, 202, 'medium'),
      ],
    ]);

    const review = await service.review(assessment({ poolStatus: 'built' }));

    expect(review.summary).toEqual({
      sets: 2,
      questionsPerSet: 2,
      common: 1,
      unique: 1,
      mixPerSet: { easy: 1, medium: 1, hard: 0 },
    });
    expect(review.sets[0]).toMatchObject({ id: 61, levelCode: 'A+' });
    expect(review.sets[0].common[0]).toMatchObject({
      questionId: 100,
      answer: 'lorp',
    });
    expect(review.sets[1].unique[0].questionId).toBe(202);
  });
});
