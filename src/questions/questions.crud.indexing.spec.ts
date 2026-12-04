import { BadRequestException } from '@nestjs/common';
import { QuestionsCrudService, answerProblem } from './questions.crud.service';

/**
 * A question that is stored but never embedded is invisible to everything that
 * reads the search index: assessment mapping cannot select it, and the
 * duplicate checks cannot see it, so generation is free to write it again.
 *
 * Two paths used to leave the index behind. Creating a question by hand wrote
 * no outbox row at all, and editing one wrote none either, so the stored vector
 * went on describing wording that had been rewritten.
 */

type OutboxRow = { questionId: number; status: string };

const STORED = {
  id: 7,
  options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
  correctOption: 3,
};

function buildService(existing: Record<string, unknown> | null = STORED) {
  const outbox: OutboxRow[] = [];

  const tx = {
    insert: () => ({
      values: (value: OutboxRow) => {
        // The question insert returns a row; the outbox insert is recorded.
        if (value && typeof value.questionId === 'number') {
          outbox.push(value);
          return Promise.resolve(undefined);
        }
        return { returning: () => Promise.resolve([{ id: 7 }]) };
      },
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => ({
          returning: () =>
            Promise.resolve(existing ? [{ ...existing, ...patch }] : []),
        }),
      }),
    }),
  };

  const db = {
    transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };

  return {
    service: new QuestionsCrudService(db as never, {} as never),
    outbox,
  };
}

const NEW_QUESTION = {
  topicName: 'Arrays',
  topicDescription: 'indexing and traversal',
  question: 'wug lorp blint',
  options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
  correctOption: 1,
} as never;

describe('creating a question by hand', () => {
  it('queues it for indexing, as generation does', async () => {
    const { service, outbox } = buildService();

    await service.create(1, NEW_QUESTION);

    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ questionId: 7, status: 'pending' });
  });
});

describe('the options and the answer key', () => {
  const edit = (patch: Record<string, unknown>) => patch as never;
  const FOUR = { '1': 'a', '2': 'b', '3': 'c', '4': 'd' };

  it('are fine when the key is one of the options', () => {
    expect(answerProblem(FOUR, 4)).toBeNull();
  });

  it('are refused when the key names no option, or an option has no text', () => {
    // A key of 5 on four options was stored, and no student could ever be
    // marked right on that question.
    expect(answerProblem(FOUR, 5)).toMatch(/correctOption/);
    expect(answerProblem(FOUR, '2')).toMatch(/correctOption/);
    expect(answerProblem(FOUR, undefined)).toMatch(/correctOption/);
    expect(answerProblem({ ...FOUR, '3': '  ' }, 1)).toMatch(/text/);
    expect(answerProblem({ ...FOUR, '3': 7 }, 1)).toMatch(/text/);
    for (const options of [undefined, null, 'x', ['a', 'b'], {}]) {
      expect(answerProblem(options, 1)).not.toBeNull();
    }
  });

  it('are checked before a question is created', async () => {
    const { service, outbox } = buildService();

    await expect(
      service.create(1, {
        ...(NEW_QUESTION as object),
        correctOption: 5,
      } as never),
    ).rejects.toThrow(BadRequestException);
    expect(outbox).toHaveLength(0);
  });

  it('are checked on the row as an edit leaves it', async () => {
    // The stored row has four options and a key of 3.
    for (const patch of [
      { correctOption: 5 },
      { options: { '1': 'a', '2': 'b' } },
    ]) {
      const { service } = buildService();
      await expect(service.update(1, 7, edit(patch))).rejects.toThrow(
        BadRequestException,
      );
    }
    const { service } = buildService();
    await expect(
      service.update(
        1,
        7,
        edit({ options: { '1': 'a', '2': 'b' }, correctOption: 2 }),
      ),
    ).resolves.toBeTruthy();
  });

  it('do not stand in the way of an edit that leaves them alone', async () => {
    // A row stored before this check, with a key that names no option.
    const { service } = buildService({
      id: 7,
      options: FOUR,
      correctOption: 9,
    });

    await expect(
      service.update(1, 7, edit({ question: 'reworded' })),
    ).resolves.toBeTruthy();
  });
});

describe('editing a question', () => {
  const edit = (patch: Record<string, unknown>) => patch as never;

  it('re-indexes when the wording changes', async () => {
    const { service, outbox } = buildService();
    await service.update(1, 7, edit({ question: 'reworded entirely' }));
    expect(outbox).toHaveLength(1);
  });

  it('re-indexes when the topic or difficulty changes', async () => {
    for (const patch of [
      { topicName: 'Loops' },
      { topicDescription: 'new description' },
      { subtopics: ['recursion'] },
      { difficulty: 'hard' },
    ]) {
      const { service, outbox } = buildService();
      await service.update(1, 7, edit(patch));
      expect(outbox).toHaveLength(1);
    }
  });

  it('does not re-index for a change the index cannot see', async () => {
    // Options and the correct answer are not part of the embedded text, so
    // fixing a wrong answer costs no embedding call.
    for (const patch of [
      { correctOption: 3 },
      { options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' } },
      { levelId: 'B' },
      { language: 'hi' },
    ]) {
      const { service, outbox } = buildService();
      await service.update(1, 7, edit(patch));
      expect(outbox).toHaveLength(0);
    }
  });

  it('queues nothing when the question does not exist', async () => {
    const { service, outbox } = buildService(null);
    await expect(service.update(1, 7, edit({ question: 'x' }))).rejects.toThrow(
      /not found/i,
    );
    expect(outbox).toHaveLength(0);
  });
});
