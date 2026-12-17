import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { QuestionsCrudService } from './questions.crud.service';

/**
 * Replacing a question in an assessment's sets.
 *
 * An instructor replaced a question and students went on seeing the old one.
 * The question was a common one - every level's set holds it, so every student
 * gets it - and the replace changed only the set the instructor was looking
 * at. The other five sets kept the old question.
 *
 * No database runs here. Selects are answered in the order the service makes
 * them; the update's WHERE clause is rendered by drizzle's own Postgres
 * dialect, so the tests check which sets the real statement would change.
 */

const dialect = new PgDialect();
const paramsOf = (cond: SQL) => dialect.sqlToQuery(cond).params;

const OLD = 4202;
const NEW = 9001;
const REQUESTED_SET = 23;
const ORG = 4;
const ALL_SETS = [21, 22, 23, 24, 25, 26];

type Row = { questionSetId: number; questionId: number; isCommon: boolean };

function chain(result: unknown[]) {
  const c: Record<string, unknown> = {};
  for (const step of ['from', 'innerJoin', 'where', 'limit', 'for']) {
    c[step] = () => c;
  }
  c.then = (
    resolve: (v: unknown[]) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return c;
}

function build(opts: {
  rows: Row[];
  target: {
    isCommon: boolean;
    aiAssessmentId: number;
    orgId?: number;
    wizardStep?: number | null;
  } | null;
  /** Whether the org has the replacement question. */
  replacementInOrg?: boolean;
  holding?: number[];
  clashes?: number[];
  /** The wizard assessment as its row lock reads it. */
  assessment?: Record<string, unknown>;
}) {
  const answers: unknown[][] = [
    opts.target ? [{ orgId: ORG, wizardStep: null, ...opts.target }] : [],
  ];
  if (opts.assessment) answers.push([opts.assessment]);
  if (opts.target?.isCommon) {
    answers.push((opts.holding ?? []).map((setId) => ({ setId })));
  }
  answers.push((opts.clashes ?? []).map((setId) => ({ setId })));
  // The replacement is looked up in the org before anything changes; the
  // question it replaces is read afterwards, for the response.
  answers.push(
    opts.replacementInOrg === false ? [] : [{ id: NEW, question: 'lorp' }],
    [{ id: OLD, question: 'wug' }],
  );

  const updates: SQL[] = [];
  let selects = 0;
  const tx = {
    select: () => {
      selects += 1;
      return chain(answers.shift() ?? []);
    },
    update: () => ({
      set: () => ({
        where: (cond: SQL) => {
          updates.push(cond);
          // What Postgres would change: rows whose set and question are both
          // named by the statement. Set ids and question ids never overlap.
          const params = paramsOf(cond);
          const changed = opts.rows
            .filter(
              (r) =>
                params.includes(r.questionSetId) &&
                params.includes(r.questionId),
            )
            .map((r) => ({ ...r, questionId: NEW }));
          return { returning: () => Promise.resolve(changed) };
        },
      }),
    }),
  };
  const db = {
    ...tx,
    transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };
  return {
    service: new QuestionsCrudService(db as never, {} as never),
    updates,
    selectCount: () => selects,
  };
}

const commonEverywhere: Row[] = ALL_SETS.map((questionSetId) => ({
  questionSetId,
  questionId: OLD,
  isCommon: true,
}));

describe('replacing a question in a question set', () => {
  it('replaces a common question in every set of the assessment', async () => {
    const { service, updates } = build({
      rows: commonEverywhere,
      target: { isCommon: true, aiAssessmentId: 5 },
      holding: ALL_SETS,
    });

    const result = await service.replaceInQuestionSet(
      OLD,
      REQUESTED_SET,
      NEW,
      ORG,
    );

    expect(updates).toHaveLength(1);
    const params = paramsOf(updates[0]);
    for (const setId of ALL_SETS) expect(params).toContain(setId);
    expect(params).toContain(OLD);
    expect(result.setsUpdated).toBe(6);
    expect([...result.updatedQuestionSetIds].sort((a, b) => a - b)).toEqual(
      ALL_SETS,
    );
  });

  it('still answers with the requested set first, as a single-row caller expects', async () => {
    const { service } = build({
      rows: commonEverywhere,
      target: { isCommon: true, aiAssessmentId: 5 },
      holding: ALL_SETS,
    });

    const result = await service.replaceInQuestionSet(
      OLD,
      REQUESTED_SET,
      NEW,
      ORG,
    );

    expect(result).toMatchObject({
      questionSetId: REQUESTED_SET,
      questionId: NEW,
      replacedQuestionId: OLD,
      replacementQuestionId: NEW,
      replacedQuestion: { id: OLD, question: 'wug' },
      replacementQuestion: { id: NEW, question: 'lorp' },
    });
  });

  it("changes only the requested set for a question that is that set's own", async () => {
    // The same question is also another set's own question - mapping used to
    // let levels share them. Replacing it in one set must leave the other.
    const rows: Row[] = [
      { questionSetId: REQUESTED_SET, questionId: OLD, isCommon: false },
      { questionSetId: 25, questionId: OLD, isCommon: false },
    ];
    const { service, updates, selectCount } = build({
      rows,
      target: { isCommon: false, aiAssessmentId: 5 },
    });

    const result = await service.replaceInQuestionSet(
      OLD,
      REQUESTED_SET,
      NEW,
      ORG,
    );

    const params = paramsOf(updates[0]);
    expect(params).toContain(REQUESTED_SET);
    expect(params).not.toContain(25);
    expect(result.setsUpdated).toBe(1);
    expect(result.updatedQuestionSetIds).toEqual([REQUESTED_SET]);
    // target, clash check, two question texts - no lookup of other sets.
    expect(selectCount()).toBe(4);
  });

  it('refuses a replacement already in the requested set, and changes nothing', async () => {
    const { service, updates } = build({
      rows: commonEverywhere,
      target: { isCommon: true, aiAssessmentId: 5 },
      holding: ALL_SETS,
      clashes: [REQUESTED_SET],
    });

    await expect(
      service.replaceInQuestionSet(OLD, REQUESTED_SET, NEW, ORG),
    ).rejects.toThrow('Replacement question already exists in the set');
    expect(updates).toHaveLength(0);
  });

  it('refuses a replacement that another set already holds, naming that set', async () => {
    // Replacing a common question changes all six sets, so the replacement
    // being set 25's own question would put it in set 25 twice.
    const { service, updates } = build({
      rows: commonEverywhere,
      target: { isCommon: true, aiAssessmentId: 5 },
      holding: ALL_SETS,
      clashes: [25],
    });

    const error = await service
      .replaceInQuestionSet(OLD, REQUESTED_SET, NEW, ORG)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toMatch(/another set/);
    expect((error as Error).message).toContain('25');
    expect(updates).toHaveLength(0);
  });

  it('is a 404 when the question is not in the requested set', async () => {
    const { service, updates } = build({ rows: [], target: null });

    await expect(
      service.replaceInQuestionSet(OLD, REQUESTED_SET, NEW, ORG),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(updates).toHaveLength(0);
  });

  it('still rejects ids that are not positive integers before touching anything', async () => {
    const { service, updates, selectCount } = build({ rows: [], target: null });

    for (const [oldId, setId, newId] of [
      [0, REQUESTED_SET, NEW],
      [OLD, -1, NEW],
      [OLD, REQUESTED_SET, 1.5],
    ]) {
      await expect(
        service.replaceInQuestionSet(oldId, setId, newId, ORG),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(selectCount()).toBe(0);
    expect(updates).toHaveLength(0);
  });
});

describe('whose sets may be changed', () => {
  const own: Row[] = [
    { questionSetId: REQUESTED_SET, questionId: OLD, isCommon: false },
  ];

  it('does not find a set of another org, and changes nothing', async () => {
    const { service, updates } = build({
      rows: own,
      target: { isCommon: false, aiAssessmentId: 5, orgId: 9 },
    });

    await expect(
      service.replaceInQuestionSet(OLD, REQUESTED_SET, NEW, ORG),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(updates).toHaveLength(0);
  });

  it("does not take a replacement from another org's bank", async () => {
    const { service, updates } = build({
      rows: own,
      target: { isCommon: false, aiAssessmentId: 5 },
      replacementInOrg: false,
    });

    const error = await service
      .replaceInQuestionSet(OLD, REQUESTED_SET, NEW, ORG)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as Error).message).toBe('Replacement question not found');
    expect(updates).toHaveLength(0);
  });

  it('changes no set of a wizard assessment that has gone live', async () => {
    // Read under the lock every wizard edit takes: students are on its sets.
    const { service, updates } = build({
      rows: own,
      target: { isCommon: false, aiAssessmentId: 15, wizardStep: 6 },
      assessment: {
        status: 'published',
        startDatetime: new Date(Date.now() - 60_000).toISOString(),
        endDatetime: null,
        deletedAt: null,
      },
    });

    const error = (await service
      .replaceInQuestionSet(OLD, REQUESTED_SET, NEW, ORG)
      .catch((e: unknown) => e)) as { code?: string; getStatus(): number };

    expect(error.code).toBe('ASSESSMENT_LIVE_LOCKED');
    expect(error.getStatus()).toBe(409);
    expect(updates).toHaveLength(0);
  });

  it('needs to know the org it is acting in', async () => {
    const { service, selectCount } = build({ rows: own, target: null });

    await expect(
      service.replaceInQuestionSet(OLD, REQUESTED_SET, NEW, 0),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(selectCount()).toBe(0);
  });
});
