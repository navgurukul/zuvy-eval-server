import { NotFoundException } from '@nestjs/common';
import { AdaptiveError } from 'src/adaptive-assessment/errors';
import {
  fakeDb,
  textOf,
  valuesIn,
} from 'src/adaptive-assessment/testing/fake-db';
import {
  MAX_BULK_DELETE,
  QuestionsCrudService,
} from './questions.crud.service';
import { zuvyQuestions } from './schema/zuvy-questions.schema';

/**
 * The Question Bank list and its bin. Design page 17: a Usage column, the
 * bin greyed out for a question in use, and "2 MCQs deleted. 1 wasn't
 * deleted because it's used in an assessment".
 */

const ORG = 4;
const ME = 7;

const question = (id: number, generationRequestId: number | null = null) => ({
  id,
  orgId: ORG,
  topicName: 'Wug',
  difficulty: 'easy',
  question: `wug ${id}?`,
  generationRequestId,
});
const use = (
  questionId: number,
  id: number,
  title = `Assessment ${id}`,
  orgId = ORG,
) => ({ questionId, id, title, orgId });

function build(answers: unknown[][], vectorDelete = jest.fn()) {
  const { db, log } = fakeDb(answers);
  vectorDelete.mockName('vector delete');
  const service = new QuestionsCrudService(
    db as never,
    { delete: vectorDelete } as never,
  );
  const logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  (service as unknown as { logger: typeof logger }).logger = logger;
  return { service, log, vectorDelete, logger };
}

describe('the Question Bank list', () => {
  /** count, the page, who uses them, who answered them, my latest request. */
  const list = (
    rows: unknown[],
    uses: unknown[] = [],
    answered: unknown[] = [],
    latest: unknown[] = [],
  ) => [[{ count: rows.length }], rows, uses, answered, latest];
  const find = (answers: unknown[][], page = 1) =>
    build(answers).service.findAll({
      orgId: ORG,
      userId: ME,
      page,
    }) as Promise<{
      data: Array<{
        id: number;
        usage: number;
        isNew: boolean;
        canDelete: boolean;
      }>;
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    }>;

  it('counts a question once per assessment, however many of its sets hold it', async () => {
    // A common question is in all six sets of assessment 15.
    const { data } = await find(
      list(
        [question(11), question(12)],
        [use(11, 15), use(11, 15), use(11, 15), use(11, 16)],
      ),
    );

    expect(data.map((q) => [q.id, q.usage])).toEqual([
      [11, 2],
      [12, 0],
    ]);
  });

  it('does not count an assessment that was deleted', async () => {
    const { service, log } = build(list([question(11)]));

    await service.findAll({ orgId: ORG, userId: ME });

    // The usage lookup is the third read.
    expect(textOf(log.conditions[2])).toContain('"deleted_at" is null');
  });

  it('greys out the bin for a question in use, or one students have answered', async () => {
    const { data } = await find(
      list(
        [question(11), question(12), question(13)],
        [use(11, 15)],
        [{ questionId: 12 }],
      ),
    );

    expect(data.map((q) => [q.id, q.canDelete])).toEqual([
      [11, false],
      [12, false],
      [13, true],
    ]);
  });

  it('marks the questions of my latest generation New', async () => {
    const { data } = await find(
      list(
        [question(11, 204), question(12, 190), question(13)],
        [],
        [],
        [{ id: 204, dismissedAt: null }],
      ),
    );

    expect(data.map((q) => [q.id, q.isNew])).toEqual([
      [11, true],
      [12, false],
      [13, false],
    ]);
  });

  it('marks nothing New once I have dismissed that generation', async () => {
    // The database leaves a dismissed request out, so there is none.
    const { data } = await find(list([question(11, 204)], [], [], []));

    expect(data[0].isNew).toBe(false);
  });

  it('counts an assessment of another org, without naming it', async () => {
    // Earlier assessments could take questions from any org's bank.
    const { service } = build([
      ...SUBQUERIES,
      [],
      [{ id: 12, question: 'wug 12?' }],
      [use(12, 15), use(12, 77, 'Their Final Exam', 9), use(12, 78, 'x', 9)],
    ]);

    const { notDeleted } = await service.removeMany(ORG, [12]);

    expect(notDeleted[0].usedIn).toEqual([
      { id: 15, title: 'Assessment 15' },
      { id: null, title: 'An assessment in another organization' },
    ]);
    expect(JSON.stringify(notDeleted)).not.toContain('Their Final Exam');
  });

  it('counts every assessment toward usage, whichever org it is in', async () => {
    const { data } = await find(
      list([question(11)], [use(11, 15), use(11, 77, 'theirs', 9)]),
    );

    expect(data[0]).toMatchObject({ usage: 2, canDelete: false });
  });

  it('filters by difficulty however the difficulty was stored', async () => {
    const { service, log } = build(list([question(11)]));

    await service.findAll({ orgId: ORG, difficulty: ' Easy ' });

    // "Easy" in the bank is easy, as the topic counts read it.
    expect(textOf(log.conditions[0])).toMatch(/LOWER\(TRIM\(.*"difficulty"/);
    expect(valuesIn(log.conditions[0])).toEqual([ORG, 'easy']);
  });

  it('looks for my latest generation among my own in this org', async () => {
    const { service, log } = build(list([question(11)]));

    await service.findAll({ orgId: ORG, userId: ME });

    expect(valuesIn(log.conditions[4])).toEqual([ORG, ME, 'generating']);
  });

  it('pages as before, and keeps every column of the question', async () => {
    const rows = [question(11), question(12)];
    const result = await build([
      [{ count: 45 }],
      rows,
      [],
      [],
      [],
    ]).service.findAll({ orgId: ORG, userId: ME, page: '2', limit: '20' });

    expect(result).toMatchObject({
      page: 2,
      limit: 20,
      total: 45,
      totalPages: 3,
    });
    expect(result.data[0]).toMatchObject(rows[0]);
  });

  it('asks for no usage when the page is empty', async () => {
    const { service, log } = build([[{ count: 0 }], []]);

    const result = await service.findAll({ orgId: ORG });

    expect(result.data).toEqual([]);
    // The count and the page, and nothing after them.
    expect(log.conditions).toHaveLength(2);
  });
});

/**
 * Deleting builds two subqueries before it runs, and each takes an answer
 * from the stand-in database though nothing reads it.
 */
const SUBQUERIES = [[], []];

describe('deleting questions', () => {
  it('deletes all three when nothing depends on them', async () => {
    const { service, vectorDelete } = build([
      ...SUBQUERIES,
      [{ id: 11 }, { id: 12 }, { id: 13 }],
    ]);

    expect(await service.removeMany(ORG, [11, 12, 13])).toEqual({
      deleted: [11, 12, 13],
      notDeleted: [],
      notFound: [],
    });
    expect(vectorDelete).toHaveBeenCalledWith('QUESTIONS', ['11', '12', '13']);
  });

  it('deletes two of three and names the third with its assessment', async () => {
    const { service, vectorDelete } = build([
      ...SUBQUERIES,
      [{ id: 11 }, { id: 13 }],
      [
        {
          id: 12,
          question:
            'Which method waits for every Promise in an array to resolve?',
        },
      ],
      [use(12, 15, 'JS Functions & Async — Adaptive Check')],
    ]);

    expect(await service.removeMany(ORG, [11, 12, 13])).toEqual({
      deleted: [11, 13],
      notDeleted: [
        {
          id: 12,
          question:
            'Which method waits for every Promise in an array to resolve?',
          reason: 'in_assessment',
          usedIn: [{ id: 15, title: 'JS Functions & Async — Adaptive Check' }],
        },
      ],
      notFound: [],
    });
    expect(vectorDelete).toHaveBeenCalledWith('QUESTIONS', ['11', '13']);
  });

  it('keeps a question students have answered, even with no assessment left using it', async () => {
    const { service } = build([
      ...SUBQUERIES,
      [],
      [{ id: 12, question: 'wug 12?' }],
      [],
    ]);

    const result = await service.removeMany(ORG, [12]);

    expect(result.deleted).toEqual([]);
    expect(result.notDeleted).toEqual([
      {
        id: 12,
        question: 'wug 12?',
        reason: 'has_student_answers',
        usedIn: [],
      },
    ]);
  });

  it('neither deletes nor reveals a question of another org', async () => {
    const { service, log, vectorDelete } = build([...SUBQUERIES, [], []]);

    expect(await service.removeMany(ORG, [99])).toEqual({
      deleted: [],
      notDeleted: [],
      notFound: [99],
    });
    // Both the delete and the look at what is left are limited to the org.
    expect(valuesIn(log.deleteConditions[0]).slice(0, 2)).toEqual([ORG, 99]);
    expect(valuesIn(log.conditions.at(-1)).slice(0, 2)).toEqual([ORG, 99]);
    expect(vectorDelete).not.toHaveBeenCalled();
  });

  it('makes the delete itself refuse a question in a set or with answers', async () => {
    const { service, log } = build([...SUBQUERIES, [{ id: 11 }]]);

    await service.removeMany(ORG, [11]);

    // Not a check made beforehand: the two conditions are part of the
    // DELETE, so a question that gained a use a moment ago is still kept.
    expect(log.deletes).toEqual([zuvyQuestions]);
    expect(textOf(log.deleteConditions[0]).match(/not exists/g)).toHaveLength(
      2,
    );
    // The subquery on sets leaves deleted assessments out.
    expect(textOf(log.conditions[0])).toContain('"deleted_at" is null');
  });

  it('treats an id listed twice as one', async () => {
    const { service } = build([...SUBQUERIES, [{ id: 11 }]]);

    expect((await service.removeMany(ORG, [11, 11])).deleted).toEqual([11]);
  });

  it('refuses a selection that is empty, malformed or too large', async () => {
    const { service, log } = build([]);
    const tooMany = Array.from(
      { length: MAX_BULK_DELETE + 1 },
      (_, i) => i + 1,
    );

    for (const ids of [[], [0], [1.5], ['11'], undefined, tooMany]) {
      const error = await service.removeMany(ORG, ids as never).catch((e) => e);

      expect(error).toBeInstanceOf(AdaptiveError);
      expect(error.code).toBe('VALIDATION_FAILED');
      expect(error.getStatus()).toBe(400);
    }
    expect(log.deletes).toHaveLength(0);
  });

  it('does not fail the delete when the search index cannot be reached', async () => {
    const { service, logger } = build(
      [...SUBQUERIES, [{ id: 11 }]],
      jest.fn(() => Promise.reject(new Error('opensearch is down'))),
    );

    expect((await service.removeMany(ORG, [11])).deleted).toEqual([11]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('opensearch is down'),
    );
  });
});

describe('deleting one question', () => {
  it('returns its id, as it always did', async () => {
    const { service } = build([...SUBQUERIES, [{ id: 11 }]]);

    expect(await service.remove(ORG, 11)).toEqual({ id: 11 });
  });

  it('is not found for a question that does not exist in the org', async () => {
    const { service } = build([...SUBQUERIES, [], []]);

    await expect(service.remove(ORG, 99)).rejects.toThrow(NotFoundException);
  });

  it('is refused for a question in use, with the assessments using it', async () => {
    const { service } = build([
      ...SUBQUERIES,
      [],
      [{ id: 12, question: 'wug 12?' }],
      [use(12, 15, 'JS Functions & Async — Adaptive Check')],
    ]);

    const error = await service.remove(ORG, 12).catch((e) => e);

    expect(error).toBeInstanceOf(AdaptiveError);
    expect(error.code).toBe('QUESTION_IN_USE');
    expect(error.getStatus()).toBe(409);
    expect(error.message).toContain('JS Functions & Async — Adaptive Check');
    expect(error.getResponse().details).toEqual({
      reason: 'in_assessment',
      usedIn: [{ id: 15, title: 'JS Functions & Async — Adaptive Check' }],
    });
  });

  it('is refused for a question students have answered', async () => {
    const { service } = build([
      ...SUBQUERIES,
      [],
      [{ id: 12, question: 'wug 12?' }],
      [],
    ]);

    const error = await service.remove(ORG, 12).catch((e) => e);

    expect(error.code).toBe('QUESTION_IN_USE');
    expect(error.getResponse().details.reason).toBe('has_student_answers');
  });
});
