import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AdaptiveError } from 'src/adaptive-assessment/errors';
import {
  fakeDb,
  textOf,
  valuesIn,
  written,
} from 'src/adaptive-assessment/testing/fake-db';
import { topic } from './db/topic.schema';
import { TopicService } from './topic.service';

/**
 * "One topic list for Question Bank, Generate with AI and Adaptive
 * Assessments. A topic added anywhere shows up everywhere." Design pages 3,
 * 18 and 22.
 */

const ORG = 4;
const ASYNC = {
  id: 5,
  orgId: ORG,
  name: 'Async Iterators',
  description: null,
  subtopic: null,
  createdAt: '2026-12-03T10:00:00.000Z',
  updatedAt: '2026-12-03T10:00:00.000Z',
};

function build(answers: unknown[][]) {
  const { db, log } = fakeDb(answers);
  return { service: new TopicService(db as never), log };
}

describe('adding a topic', () => {
  it('stores the name tidied, under a lock on the org', async () => {
    const { service, log } = build([[]]);

    const created = await service.create(ORG, {
      name: '  Async   Iterators ',
    });

    expect(written(log.inserts, topic)[0]).toMatchObject({
      orgId: ORG,
      name: 'Async Iterators',
    });
    expect(created).toMatchObject({ name: 'Async Iterators', subtopic: [] });
    expect(log.executed).toBe(1);
  });

  it('refuses a name the org already has, however it is cased, and says which topic', async () => {
    const { service, log } = build([[{ id: 5, name: 'Async Iterators' }]]);

    const error = await service
      .create(ORG, { name: 'async iterators' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(AdaptiveError);
    expect(error.code).toBe('TOPIC_EXISTS');
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().details).toEqual({
      topicId: 5,
      name: 'Async Iterators',
    });
    expect(log.inserts).toHaveLength(0);
  });

  it("looks for the name in the caller's org only", async () => {
    const { service, log } = build([[]]);

    await service.create(ORG, { name: 'Async  ITERATORS' });

    expect(valuesIn(log.conditions[0])).toEqual([ORG, 'async iterators']);
  });

  it('refuses a name that is empty or only spaces', async () => {
    const { service, log } = build([]);

    for (const name of ['', '   ', undefined]) {
      await expect(service.create(ORG, { name } as never)).rejects.toThrow(
        BadRequestException,
      );
    }
    expect(log.executed).toBe(0);
    expect(log.inserts).toHaveLength(0);
  });
});

describe('renaming a topic', () => {
  it('is refused when it would make a second topic of a name the org has', async () => {
    const { service, log } = build([[{ id: 5, name: 'Async Iterators' }]]);

    const error = await service
      .update(ORG, 9, { name: ' async  iterators' })
      .catch((e) => e);

    expect(error.code).toBe('TOPIC_EXISTS');
    expect(error.getResponse().details).toEqual({
      topicId: 5,
      name: 'Async Iterators',
    });
    expect(log.updates).toHaveLength(0);
    // Any topic of that name in the org, other than the one being renamed.
    expect(valuesIn(log.conditions[0])).toEqual([ORG, 'async iterators', 9]);
  });

  it('stores the new name tidied, when no other topic has it', async () => {
    const { service, log } = build([[]]);

    await service.update(ORG, 9, { name: '  Async   Generators ' });

    expect(written(log.updates, topic)[0]).toMatchObject({
      name: 'Async Generators',
    });
    expect(log.executed).toBe(1);
  });

  it('is refused for a new name while the Question Bank holds its questions', async () => {
    // Questions find their topic by name. Renamed, "JS Basics" showed none
    // of its 200 questions, and could then be deleted from under them.
    const { service, log } = build([
      [],
      [{ name: 'JS Basics' }],
      [{ count: 200 }],
      [],
    ]);

    const error = await service
      .update(ORG, 9, { name: 'JavaScript Basics' })
      .catch((e) => e);

    expect(error.code).toBe('TOPIC_IN_USE');
    expect(error.message).toContain('cannot be renamed');
    expect(error.getResponse().details).toEqual({
      questions: 200,
      assessments: [],
    });
    expect(log.updates).toHaveLength(0);
    // Its questions are counted under the name it has now.
    expect(valuesIn(log.conditions[2])).toEqual([ORG, 'js basics']);
  });

  it('is refused for a new name while an assessment has it selected', async () => {
    const using = [{ id: 15, title: 'JS Functions & Async' }];
    const { service, log } = build([
      [],
      [{ name: 'JS Basics' }],
      [{ count: 0 }],
      using,
    ]);

    const error = await service
      .update(ORG, 9, { name: 'JavaScript Basics' })
      .catch((e) => e);

    expect(error.code).toBe('TOPIC_IN_USE');
    expect(error.getResponse().details.assessments).toEqual(using);
    expect(log.updates).toHaveLength(0);
  });

  it('may change case and spacing whatever leans on it: those still find it', async () => {
    const { service, log } = build([[], [{ name: 'js  basics' }]]);

    await service.update(ORG, 9, { name: 'JS Basics' });

    expect(written(log.updates, topic)[0]).toMatchObject({ name: 'JS Basics' });
    // The clash and the topic itself; nothing was counted.
    expect(log.conditions).toHaveLength(2);
  });

  it('looks for no clash when the name is not being changed', async () => {
    const { service, log } = build([]);

    await service.update(ORG, 9, { description: 'lorp' });

    expect(log.conditions).toHaveLength(0);
    expect(log.executed).toBe(0);
    expect(written(log.updates, topic)[0]).not.toHaveProperty('name');
  });

  it('refuses a name that is only spaces', async () => {
    const { service, log } = build([]);

    await expect(service.update(ORG, 9, { name: '   ' })).rejects.toThrow(
      BadRequestException,
    );
    expect(log.updates).toHaveLength(0);
  });
});

describe('deleting a topic', () => {
  it('deletes one that nothing leans on', async () => {
    const { service, log } = build([[ASYNC], [{ count: 0 }], [], [{ id: 5 }]]);

    expect(await service.remove(ORG, 5)).toEqual({ id: 5, deleted: true });
    expect(log.deletes).toEqual([topic]);
  });

  it('is refused while the Question Bank holds its questions', async () => {
    const { service, log } = build([[ASYNC], [{ count: 3 }], []]);

    const error = await service.remove(ORG, 5).catch((e) => e);

    expect(error.code).toBe('TOPIC_IN_USE');
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse().details).toEqual({
      questions: 3,
      assessments: [],
    });
    expect(log.deletes).toHaveLength(0);
  });

  it('is refused while an assessment has it selected', async () => {
    const using = [{ id: 15, title: 'JS Functions & Async' }];
    const { service, log } = build([[ASYNC], [{ count: 0 }], using]);

    const error = await service.remove(ORG, 5).catch((e) => e);

    expect(error.code).toBe('TOPIC_IN_USE');
    expect(error.message).toContain('JS Functions & Async');
    expect(error.getResponse().details).toEqual({
      questions: 0,
      assessments: using,
    });
    expect(log.deletes).toHaveLength(0);
  });

  it('counts its questions in the org, and looks in assessments not deleted', async () => {
    const { service, log } = build([[ASYNC], [{ count: 0 }], [], [{ id: 5 }]]);

    await service.remove(ORG, 5);

    // The topic itself, then its questions, then the assessments.
    expect(valuesIn(log.conditions[1])).toEqual([ORG, 'async iterators']);
    expect(textOf(log.conditions[2])).toContain('"deleted_at" is null');
    expect(valuesIn(log.conditions[2])).toEqual(['[{"topicId":5}]']);
  });

  it('is not found for a topic of another org', async () => {
    const { service, log } = build([[]]);

    await expect(service.remove(ORG, 5)).rejects.toThrow(NotFoundException);
    expect(log.deletes).toHaveLength(0);
  });
});

describe('topics with their counts', () => {
  const row = (
    id: number,
    name: string,
    questionId: number | null,
    difficulty: string | null,
  ) => ({ id, name, createdAt: ASYNC.createdAt, questionId, difficulty });

  it('gives each topic its total, its counts and when it was added', async () => {
    const { service } = build([
      [
        row(1, 'Closures', 11, 'easy'),
        row(1, 'Closures', 12, ' Medium '),
        // A question with no difficulty is in the total and in no column.
        row(1, 'Closures', 13, null),
      ],
    ]);

    expect(await service.getAllTopicsWithDifficultyLevels(ORG)).toEqual([
      {
        id: 1,
        name: 'Closures',
        createdAt: ASYNC.createdAt,
        total: 3,
        difficultyLevel: { easy: 1, medium: 1, hard: 0 },
      },
    ]);
  });

  it('lists a name the org has several times once, as its oldest topic', async () => {
    // "html" was added fourteen times before a second copy was refused.
    // Questions belong to a topic by name, so every copy joins to the same
    // questions and showed the same counts.
    const copies = [169, 123, 135].flatMap((id) => [
      row(id, id === 135 ? 'HTML ' : 'html', 11, 'easy'),
      row(id, id === 135 ? 'HTML ' : 'html', 12, 'hard'),
    ]);
    const { service } = build([
      [row(7, 'Closures', 20, 'easy'), ...copies, row(9, 'CSS', null, null)],
    ]);

    const list = await service.getAllTopicsWithDifficultyLevels(ORG);

    expect(list.map((t) => [t.id, t.name, t.total])).toEqual([
      [7, 'Closures', 1],
      // In the place the name first came, with its own two questions.
      [123, 'html', 2],
      [9, 'CSS', 0],
    ]);
  });

  it('still returns a copy that is asked for by its id', async () => {
    const { service } = build([
      [row(123, 'html', 11, 'easy'), row(169, 'html', 11, 'easy')],
    ]);

    const list = await service.getAllTopicsWithDifficultyLevels(
      ORG,
      'html',
      169,
    );

    expect(list.map((t) => t.id)).toEqual([169]);
  });

  it('keeps the plain list to one topic of each name too', async () => {
    const topicRow = (id: number, name: string) => ({ ...ASYNC, id, name });
    const { service } = build([
      [
        topicRow(120, 'Functions and Scope'),
        topicRow(109, 'functions and  scope'),
        topicRow(5, 'Async Iterators'),
      ],
    ]);

    expect((await service.findAll(ORG)).map((t) => t.id)).toEqual([109, 5]);
  });

  it('returns a topic with no questions, with zeros', async () => {
    const { service } = build([[row(5, 'Async Iterators', null, null)]]);

    expect(await service.getAllTopicsWithDifficultyLevels(ORG)).toEqual([
      {
        id: 5,
        name: 'Async Iterators',
        createdAt: ASYNC.createdAt,
        total: 0,
        difficultyLevel: { easy: 0, medium: 0, hard: 0 },
      },
    ]);
  });
});
