import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AdaptiveAssessmentModule } from 'src/adaptive-assessment/adaptive-assessment.module';
import { AdaptiveError, fail } from 'src/adaptive-assessment/errors';
import { fakeDb, written } from 'src/adaptive-assessment/testing/fake-db';
import { DRIZZLE_DB } from 'src/db/constant';
import { VECTOR_STORE } from 'src/vector/constants';
import { DbModule } from 'src/db/db.module';
import { NotificationzModule } from 'src/notificationz/notificationz.module';
import { GenerateQuestionsDto } from './dto/generate-questions.dto';
import { GenerationRequestsController } from './generation-requests.controller';
import { GenerationRequestsService } from './generation-requests.service';
import { QuestionsProcessor } from './questions.processor';
import { QuestionsService } from './questions.service';
import { zuvyQuestions } from './schema/zuvy-questions.schema';

/**
 * A generation request from the endpoint to the worker: it is recorded
 * before its jobs are queued, every job and every stored question carries
 * its id, and it hears when each job ends. Design pages 15 to 21.
 */

/** The request of design page 18: the 28 questions an assessment is short of. */
const GAP_REQUEST = {
  numberOfQuestions: 28,
  bloomsLevel: 'apply',
  learningObjectives: 'Learners can handle errors in async code',
  sourceAssessmentId: 15,
  topicConfigurations: [
    {
      topicName: 'Async/Await & Promises',
      topicDescription: 'promises',
      totalQuestions: 8,
      questionCounts: { easy: 0, medium: 4, hard: 4 },
    },
    {
      topicName: 'Error Handling',
      topicDescription: 'try and catch',
      totalQuestions: 20,
      questionCounts: { easy: 7, medium: 7, hard: 6 },
    },
  ],
} as GenerateQuestionsDto;

const SHORT_28 = {
  shortages: [
    { topicName: 'Async/Await & Promises', difficulty: 'medium', short: 4 },
    { topicName: 'Async/Await & Promises', difficulty: 'hard', short: 4 },
    { topicName: 'Error Handling', difficulty: 'easy', short: 7 },
    { topicName: 'Error Handling', difficulty: 'medium', short: 7 },
    { topicName: 'Error Handling', difficulty: 'hard', short: 6 },
  ],
  totalShort: 28,
};

const OLD_WAY = {
  numberOfQuestions: 10,
  topicConfigurations: [
    { topicName: 'Wug', topicDescription: 'lorp', totalQuestions: 10 },
  ],
} as GenerateQuestionsDto;

function build(opts: { addFailsAt?: number } = {}) {
  // Every topic lookup finds nothing, so names are used as sent.
  const { db, log } = fakeDb([]);
  let added = 0;
  const queue = {
    add: jest.fn((_name: string, _data: Record<string, unknown>) => {
      if (added === opts.addFailsAt) {
        return Promise.reject(new Error('redis is down'));
      }
      added += 1;
      return Promise.resolve({ id: `job-${added}` });
    }),
  };
  const requests = {
    open: jest.fn(() => Promise.resolve({ id: 204 })),
    mine: jest.fn(() => Promise.resolve({ id: 190 })),
    assessmentShortage: jest.fn(() => Promise.resolve(SHORT_28)),
    queueingStopped: jest.fn(() => Promise.resolve()),
    payloadForRetry: jest.fn(() => Promise.resolve(GAP_REQUEST)),
    payloadForRemaining: jest.fn(() => Promise.resolve(GAP_REQUEST)),
  };
  const service = new QuestionsService(
    queue as never,
    db as never,
    requests as never,
  );
  const jobs = () => queue.add.mock.calls.map((call) => call[1]);
  const opened = () =>
    (requests.open.mock.calls as unknown[][])[0][0] as Record<string, unknown>;
  return { service, queue, requests, log, jobs, opened };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => (e instanceof AdaptiveError ? e.code : `not coded: ${e}`),
  );

describe('starting a generation', () => {
  it('records one request with the counts of both topics', async () => {
    const { service, opened } = build();

    await service.enqueueGeneration(GAP_REQUEST, 4, '7');

    expect(opened()).toMatchObject({
      orgId: 4,
      requestedBy: 7,
      totalRequested: 28,
      totalJobs: 3,
      sourceAssessmentId: 15,
      retryOfId: null,
      requested: [
        {
          topicName: 'Async/Await & Promises',
          easy: 0,
          medium: 4,
          hard: 4,
          unspecified: 0,
        },
        {
          topicName: 'Error Handling',
          easy: 7,
          medium: 7,
          hard: 6,
          unspecified: 0,
        },
      ],
    });
  });

  it('records the request before queueing, and gives every job its id', async () => {
    const { service, queue, requests, jobs } = build();

    await service.enqueueGeneration(GAP_REQUEST, 4, '7');

    expect(requests.open.mock.invocationCallOrder[0]).toBeLessThan(
      queue.add.mock.invocationCallOrder[0],
    );
    expect(jobs()).toHaveLength(3);
    expect(jobs().every((job) => job.generationRequestId === 204)).toBe(true);
  });

  it('gives each job an id the queue accepts, whatever the topic is called', async () => {
    // The id used to carry the topic name, and the queue refuses an id
    // with a colon in it: every request for such a topic failed.
    const { service, queue } = build();

    await service.enqueueGeneration(
      {
        numberOfQuestions: 10,
        topicConfigurations: [
          {
            topicName: 'Module 3: Arrays',
            topicDescription: 'lorp',
            totalQuestions: 10,
          },
        ],
      } as GenerateQuestionsDto,
      4,
      '7',
    );

    const ids = (queue.add.mock.calls as unknown[][]).map(
      (call) => (call[2] as { jobId: string }).jobId,
    );
    expect(ids).toEqual(['gen-204-0']);
  });

  it('returns the request id beside what it always returned', async () => {
    const { service } = build();

    expect(await service.enqueueGeneration(GAP_REQUEST, 4, '7')).toEqual({
      message: 'Question generation jobs enqueued. You are not blocked.',
      totalJobs: 3,
      jobIds: ['job-1', 'job-2', 'job-3'],
      generationRequestId: 204,
      status: 'generating',
      totalRequested: 28,
    });
  });

  it('still works for a request made the old way', async () => {
    const { service, opened, jobs, requests } = build();

    const result = await service.enqueueGeneration(OLD_WAY, 4, '7');

    expect(result).toMatchObject({ totalJobs: 1, jobIds: ['job-1'] });
    expect(opened()).toMatchObject({
      sourceAssessmentId: null,
      retryOfId: null,
      totalRequested: 10,
      requested: [
        { topicName: 'Wug', easy: 0, medium: 0, hard: 0, unspecified: 10 },
      ],
    });
    expect(jobs()[0]).toMatchObject({ topic: 'Wug', count: 10, orgId: 4 });
    expect(requests.assessmentShortage).not.toHaveBeenCalled();
    expect(requests.mine).not.toHaveBeenCalled();
  });

  it('carries the course content and one spelling of the cognitive level to every job', async () => {
    const { service, jobs } = build();

    await service.enqueueGeneration(
      { ...GAP_REQUEST, bloomsLevel: ' Apply ', context: ' Week 3 notes ' },
      4,
      '7',
    );

    for (const job of jobs()) {
      expect(job).toMatchObject({
        bloomsLevel: 'apply',
        context: 'Week 3 notes',
      });
    }
  });

  it('keeps what was asked on the request, to ask again later', async () => {
    const { service, opened } = build();

    await service.enqueueGeneration(
      { ...GAP_REQUEST, retryOfRequestId: 190 },
      4,
      '7',
    );

    expect(opened().payload).toMatchObject({
      bloomsLevel: 'apply',
      sourceAssessmentId: 15,
      topicConfigurations: GAP_REQUEST.topicConfigurations,
    });
    // The link to the earlier request is the row's, not the payload's.
    expect(opened().retryOfId).toBe(190);
    expect(
      (opened().payload as GenerateQuestionsDto).retryOfRequestId,
    ).toBeUndefined();
  });

  it('refuses an unknown cognitive level before recording or queueing anything', async () => {
    const { service, queue, requests } = build();

    expect(
      await codeOf(
        service.enqueueGeneration(
          { ...GAP_REQUEST, bloomsLevel: 'memorise' },
          4,
          '7',
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(requests.open).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('filling the gap of an assessment', () => {
  const asking = (hard: number) => ({
    ...GAP_REQUEST,
    topicConfigurations: [
      GAP_REQUEST.topicConfigurations[0],
      {
        ...GAP_REQUEST.topicConfigurations[1],
        totalQuestions: 14 + hard,
        questionCounts: { easy: 7, medium: 7, hard },
      },
    ],
  });

  it('is refused below what the assessment needs, and says where', async () => {
    const { service, queue, requests } = build();

    const error = await service
      .enqueueGeneration(asking(5), 4, '7')
      .catch((e) => e);

    expect(error.code).toBe('BELOW_ASSESSMENT_MINIMUM');
    expect(error.getStatus()).toBe(400);
    expect(error.getResponse().details.below).toEqual([
      {
        topicName: 'Error Handling',
        difficulty: 'hard',
        minimum: 6,
        requested: 5,
      },
    ]);
    expect(requests.open).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('is accepted at exactly the shortage, and above it', async () => {
    expect(
      await codeOf(build().service.enqueueGeneration(asking(6), 4, '7')),
    ).toBeNull();
    expect(
      await codeOf(build().service.enqueueGeneration(asking(9), 4, '7')),
    ).toBeNull();
  });

  it("checks the assessment as the caller, so another org's is refused", async () => {
    const { service, queue, requests } = build();
    requests.assessmentShortage.mockRejectedValueOnce(
      fail(403, 'ORG_MISMATCH', 'another organization'),
    );

    expect(await codeOf(service.enqueueGeneration(GAP_REQUEST, 4, '7'))).toBe(
      'ORG_MISMATCH',
    );
    expect(requests.assessmentShortage).toHaveBeenCalledWith(15, {
      userId: 7,
      orgId: 4,
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("links only to the caller's own earlier request", async () => {
    const { service, queue, requests } = build();
    requests.mine.mockRejectedValueOnce(
      fail(404, 'GENERATION_REQUEST_NOT_FOUND', 'not yours'),
    );

    expect(
      await codeOf(
        service.enqueueGeneration(
          { ...OLD_WAY, retryOfRequestId: 190 },
          4,
          '7',
        ),
      ),
    ).toBe('GENERATION_REQUEST_NOT_FOUND');
    expect(requests.mine).toHaveBeenCalledWith(190, { userId: 7, orgId: 4 });
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('when the queue fails part-way', () => {
  it('tells the request how many jobs it really has, and passes the failure on', async () => {
    const { service, requests } = build({ addFailsAt: 1 });

    await expect(
      service.enqueueGeneration(GAP_REQUEST, 4, '7'),
    ).rejects.toThrow('redis is down');

    expect(requests.queueingStopped).toHaveBeenCalledWith(
      204,
      1,
      expect.objectContaining({ message: 'redis is down' }),
    );
  });
});

describe('asking again', () => {
  const CALLER = { userId: 7, orgId: 4 };

  it('retries a failed request with the same counts, linked to it', async () => {
    const { service, requests, opened } = build();

    const result = await service.retry(190, CALLER);

    expect(requests.payloadForRetry).toHaveBeenCalledWith(190, CALLER);
    expect(opened()).toMatchObject({
      retryOfId: 190,
      totalRequested: 28,
      sourceAssessmentId: 15,
      requestedBy: 7,
      orgId: 4,
    });
    expect(result.generationRequestId).toBe(204);
  });

  it('generates the remaining questions, linked to the request that fell short', async () => {
    const { service, requests, opened } = build();
    requests.payloadForRemaining.mockResolvedValueOnce({
      ...GAP_REQUEST,
      numberOfQuestions: 4,
      topicConfigurations: [
        {
          topicName: 'Error Handling',
          topicDescription: 'try and catch',
          totalQuestions: 4,
          questionCounts: { easy: 0, medium: 0, hard: 4 },
        },
      ],
    });

    await service.generateRemaining(204, CALLER);

    expect(opened()).toMatchObject({
      retryOfId: 204,
      totalRequested: 4,
      requested: [{ topicName: 'Error Handling', easy: 0, medium: 0, hard: 4 }],
    });
  });

  it('is not held to the minimum again: it asks for what the first request did', async () => {
    const { service, requests } = build();
    // The assessment is short of far more now than the four still missing.
    requests.payloadForRemaining.mockResolvedValueOnce({
      ...GAP_REQUEST,
      topicConfigurations: [
        {
          topicName: 'Error Handling',
          topicDescription: 'try and catch',
          totalQuestions: 4,
          questionCounts: { easy: 0, medium: 0, hard: 4 },
        },
      ],
    });

    expect(await codeOf(service.generateRemaining(204, CALLER))).toBeNull();
    // The assessment is still checked: it must exist and be the caller's.
    expect(requests.assessmentShortage).toHaveBeenCalledWith(15, CALLER);
  });
});

describe('asking again after the assessment was deleted', () => {
  const CALLER = { userId: 7, orgId: 4 };
  const gone = () => fail(404, 'ASSESSMENT_NOT_FOUND', 'deleted');

  it('retries all the same, without the link to it', async () => {
    const { service, requests, opened, queue } = build();
    requests.assessmentShortage.mockRejectedValueOnce(gone());

    const result = await service.retry(190, CALLER);

    expect(result.generationRequestId).toBe(204);
    expect(queue.add).toHaveBeenCalled();
    expect(opened()).toMatchObject({
      sourceAssessmentId: null,
      retryOfId: 190,
    });
    expect(
      (opened().payload as GenerateQuestionsDto).sourceAssessmentId,
    ).toBeUndefined();
  });

  it("still refuses another org's assessment", async () => {
    const { service, requests, queue } = build();
    requests.assessmentShortage.mockRejectedValueOnce(
      fail(403, 'ORG_MISMATCH', 'another organization'),
    );

    expect(await codeOf(service.retry(190, CALLER))).toBe('ORG_MISMATCH');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('refuses a first request for an assessment that is gone', async () => {
    const { service, requests, queue } = build();
    requests.assessmentShortage.mockRejectedValueOnce(gone());

    expect(await codeOf(service.enqueueGeneration(GAP_REQUEST, 4, '7'))).toBe(
      'ASSESSMENT_NOT_FOUND',
    );
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('storing generated questions', () => {
  const ROW = {
    orgId: 4,
    topicName: 'Wug',
    topicDescription: 'lorp',
    question: 'blint?',
    options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
    correctOption: 1,
  };

  it('stamps each with the request that asked for it', async () => {
    const { service, log } = build();

    await service.createManyWithOutbox([ROW, ROW], '7', 204);

    expect(
      written(log.inserts, zuvyQuestions)[0].map(
        (q: { generationRequestId: number }) => q.generationRequestId,
      ),
    ).toEqual([204, 204]);
  });

  it('stamps nothing on questions no request asked for', async () => {
    const { service, log } = build();

    await service.createManyWithOutbox([ROW], '7');

    expect(written(log.inserts, zuvyQuestions)[0][0].generationRequestId).toBe(
      null,
    );
  });
});

describe('the pieces as Nest puts them together', () => {
  it('finds what tracking leans on in the modules it imports', async () => {
    process.env.JWT_SECRET_KEY = 'a-test-key-that-signs-nothing';
    // The model clients refuse to be made without a key, and GitHub's runner
    // has none. Nothing here calls a model.
    process.env.OPENAI_KEY ||= 'wug';
    process.env.GOOGLE_GENAI_API_KEY ||= 'wug';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        DbModule,
        NotificationzModule,
        AdaptiveAssessmentModule,
      ],
      controllers: [GenerationRequestsController],
      providers: [
        GenerationRequestsService,
        QuestionsService,
        { provide: getQueueToken('llm-generation'), useValue: {} },
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue({})
      // The adaptive module reaches the search index through the question
      // explanations; the real client calls its server as soon as it is made.
      .overrideProvider(VECTOR_STORE)
      .useValue({})
      .compile();

    expect(moduleRef.get(GenerationRequestsController)).toBeDefined();
    await moduleRef.close();
  });
});

describe('the worker reporting to the request', () => {
  const job = (over: Record<string, unknown> = {}) => ({
    id: 'job-1',
    name: 'generate-topic-batch',
    attemptsMade: 0,
    opts: { attempts: 5 },
    data: { topic: 'Wug', count: 10, generationRequestId: 204 },
    ...over,
  });

  function worker(
    run: () => Promise<void>,
    requests: { jobFinished: jest.Mock } | undefined = {
      jobFinished: jest.fn(() => Promise.resolve()),
    },
  ) {
    const processor = new QuestionsProcessor(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      requests as never,
    );
    const internals = processor as unknown as {
      handleGenerateTopicBatch: () => Promise<void>;
      logger: Record<string, jest.Mock>;
    };
    internals.handleGenerateTopicBatch = run;
    internals.logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    return { processor, requests, logger: internals.logger };
  }

  it('says the job has ended when it succeeds', async () => {
    const { processor, requests } = worker(() => Promise.resolve());

    await processor.process(job() as never);

    expect(requests!.jobFinished).toHaveBeenCalledWith(204, undefined);
  });

  it('says nothing after a failed attempt that will be tried again', async () => {
    const { processor, requests } = worker(() =>
      Promise.reject(new Error('rate limited')),
    );

    await expect(
      processor.process(job({ attemptsMade: 3 }) as never),
    ).rejects.toThrow('rate limited');

    expect(requests!.jobFinished).not.toHaveBeenCalled();
  });

  it('says the job has ended when its last attempt fails, and why', async () => {
    const { processor, requests } = worker(() =>
      Promise.reject(new Error('rate limited')),
    );

    await expect(
      processor.process(job({ attemptsMade: 4 }) as never),
    ).rejects.toThrow('rate limited');

    expect(requests!.jobFinished).toHaveBeenCalledWith(
      204,
      expect.objectContaining({ message: 'rate limited' }),
    );
  });

  it('does not fail a finished job because the request could not be told', async () => {
    // Failing here would run the job again and store its questions twice.
    const { processor, logger } = worker(() => Promise.resolve(), {
      jobFinished: jest.fn(() => Promise.reject(new Error('db is down'))),
    });

    await expect(processor.process(job() as never)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('generation request 204'),
    );
  });

  it('runs a job queued before requests were tracked', async () => {
    const { processor, requests } = worker(() => Promise.resolve());

    await processor.process(
      job({ data: { topic: 'Wug', count: 10 } }) as never,
    );

    expect(requests!.jobFinished).not.toHaveBeenCalled();
  });
});
