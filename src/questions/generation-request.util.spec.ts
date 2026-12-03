import { GenerateQuestionsDto } from './dto/generate-questions.dto';
import {
  MAX_CONTEXT_LENGTH,
  MAX_QUESTIONS_PER_REQUEST,
  STALE_AFTER_MS,
  belowMinimum,
  isStale,
  outcomeOf,
  payloadFor,
  progressOf,
  remainingOf,
  requestProblems,
  requestedCountsOf,
  tidied,
  totalOf,
} from './generation-request.util';

/**
 * The example the design carries through pages 3, 18, 20 and 21: an
 * assessment 28 questions short, a request for those 28, and 23 arriving.
 */
const ASKED = [
  { topicName: 'Async/Await & Promises', easy: 0, medium: 4, hard: 4 },
  { topicName: 'Error Handling', easy: 7, medium: 7, hard: 6 },
];
const stored = (topicName: string, difficulty: string, count: number) => ({
  topicName,
  difficulty,
  count,
});
const ALL_28 = [
  stored('Async/Await & Promises', 'medium', 4),
  stored('Async/Await & Promises', 'hard', 4),
  stored('Error Handling', 'easy', 7),
  stored('Error Handling', 'medium', 7),
  stored('Error Handling', 'hard', 6),
];
const ONLY_23 = [
  stored('Async/Await & Promises', 'medium', 4),
  stored('Async/Await & Promises', 'hard', 3),
  stored('Error Handling', 'easy', 7),
  stored('Error Handling', 'medium', 7),
  stored('Error Handling', 'hard', 2),
];

const request = (over: Partial<GenerateQuestionsDto> = {}) =>
  ({
    numberOfQuestions: 10,
    topicConfigurations: [
      { topicName: 'Wug', topicDescription: 'lorp', totalQuestions: 10 },
    ],
    ...over,
  }) as GenerateQuestionsDto;

describe('what is wrong with a request', () => {
  it('is nothing, for a request made the old way', () => {
    expect(requestProblems(request())).toEqual([]);
    expect(
      requestProblems(request({ bloomsLevel: undefined, context: undefined })),
    ).toEqual([]);
  });

  it('accepts the cognitive levels of the dialog, however they are cased', () => {
    for (const level of ['remember', 'Understand', ' APPLY ', 'analyze']) {
      expect(requestProblems(request({ bloomsLevel: level }))).toEqual([]);
    }
  });

  it('refuses a cognitive level that is not one', () => {
    const problems = requestProblems(request({ bloomsLevel: 'memorise' }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^bloomsLevel must be one of: remember,/);
  });

  it('refuses course content that is too long, and says by how much', () => {
    const context = 'x'.repeat(MAX_CONTEXT_LENGTH + 1);

    expect(requestProblems(request({ context }))).toEqual([
      `context must be at most ${MAX_CONTEXT_LENGTH} characters. It has ${MAX_CONTEXT_LENGTH + 1}.`,
    ]);
    expect(
      requestProblems(request({ context: 'x'.repeat(MAX_CONTEXT_LENGTH) })),
    ).toEqual([]);
  });

  it('refuses an assessment or request id that is not a positive whole number', () => {
    expect(
      requestProblems(
        request({ sourceAssessmentId: 0, retryOfRequestId: 1.5 }),
      ),
    ).toEqual([
      'sourceAssessmentId must be a positive integer.',
      'retryOfRequestId must be a positive integer.',
    ]);
    expect(
      requestProblems(request({ sourceAssessmentId: '15' as never })),
    ).toHaveLength(1);
  });

  it('names text too long for the column it is stored in', () => {
    // It used to be refused only at the final save, after every paid round.
    const style = (length: number) =>
      requestProblems(request({ questionStyle: 'x'.repeat(length) }));
    expect(style(50)).toEqual([]);
    expect(style(51)[0]).toMatch(/questionStyle must be at most 50/);
    expect(
      requestProblems(request({ targetAudience: 'x'.repeat(256) }))[0],
    ).toMatch(/targetAudience must be at most 255/);

    const longTopic = request();
    longTopic.topicConfigurations[0].topicName = 'x'.repeat(256);
    expect(requestProblems(longTopic)[0]).toMatch(
      /topicConfigurations\[0\]\.topicName must be at most 255/,
    );
  });

  it('refuses more questions than one request may ask for', () => {
    const tooMany = request({
      topicConfigurations: [
        {
          topicName: 'Wug',
          topicDescription: 'lorp',
          totalQuestions: MAX_QUESTIONS_PER_REQUEST,
        },
        { topicName: 'Blint', topicDescription: 'lorp', totalQuestions: 1 },
      ],
    });

    expect(requestProblems(tooMany)[0]).toMatch(/at most 500 questions/);
    tooMany.topicConfigurations.pop();
    expect(requestProblems(tooMany)).toEqual([]);
  });
});

describe('a request whose topics are not a list', () => {
  it('is left for the check that has always refused it', () => {
    // It used to be read as a list here and fail before reaching that check.
    for (const topicConfigurations of [undefined, null, 'Wug', { 0: 'x' }]) {
      expect(
        requestProblems(request({ topicConfigurations } as never)),
      ).toEqual([]);
    }
  });
});

describe('tidying a request', () => {
  it('gives the cognitive level one spelling and trims the course content', () => {
    const tidy = tidied(
      request({ bloomsLevel: ' Apply ', context: '  closures  ' }),
    );

    expect(tidy.bloomsLevel).toBe('apply');
    expect(tidy.context).toBe('closures');
  });

  it('drops course content that is only spaces', () => {
    expect(tidied(request({ context: '   ' })).context).toBeUndefined();
  });

  it('leaves everything else as it was sent', () => {
    const sent = request({ learningObjectives: 'wug', sourceAssessmentId: 15 });

    expect(tidied(sent)).toMatchObject(sent);
  });
});

describe('what a request asked for', () => {
  const job = (
    topicName: string,
    count: number,
    batchQuestionCounts?: { easy: number; medium: number; hard: number },
  ) => ({ topic: topicName, topicName, count, batchQuestionCounts });

  it('adds the batches of a topic into one row', () => {
    const requested = requestedCountsOf([
      job('Error Handling', 10, { easy: 4, medium: 3, hard: 3 }),
      job('Error Handling', 10, { easy: 3, medium: 4, hard: 3 }),
      job('Async/Await & Promises', 8, { easy: 0, medium: 4, hard: 4 }),
    ]);

    expect(requested).toEqual([
      {
        topicName: 'Error Handling',
        easy: 7,
        medium: 7,
        hard: 6,
        unspecified: 0,
      },
      {
        topicName: 'Async/Await & Promises',
        easy: 0,
        medium: 4,
        hard: 4,
        unspecified: 0,
      },
    ]);
    expect(totalOf(requested)).toBe(28);
  });

  it('records a topic asked for with no difficulty as unspecified', () => {
    const requested = requestedCountsOf([job('Wug', 10), job('Wug', 5)]);

    expect(requested).toEqual([
      { topicName: 'Wug', easy: 0, medium: 0, hard: 0, unspecified: 15 },
    ]);
    expect(totalOf(requested)).toBe(15);
  });

  it('treats two spellings of a topic as one', () => {
    expect(requestedCountsOf([job('Wug', 3), job(' wug ', 4)])).toHaveLength(1);
  });
});

describe('how far a request has got', () => {
  it('is complete when everything asked for is in the bank', () => {
    const progress = progressOf(ASKED, ALL_28);

    expect(progress).toMatchObject({
      totalRequested: 28,
      totalGenerated: 28,
      stored: 28,
      gaps: [],
    });
    expect(outcomeOf(progress)).toBe('completed');
  });

  it('has gaps when 23 of the 28 arrived, and names each one', () => {
    const progress = progressOf(ASKED, ONLY_23);

    expect(progress.totalRequested).toBe(28);
    expect(progress.totalGenerated).toBe(23);
    // "Error Handling · Hard — asked for 6, got 2 (4 missing)"
    expect(progress.gaps).toEqual([
      {
        topicName: 'Async/Await & Promises',
        difficulty: 'hard',
        requested: 4,
        generated: 3,
        missing: 1,
      },
      {
        topicName: 'Error Handling',
        difficulty: 'hard',
        requested: 6,
        generated: 2,
        missing: 4,
      },
    ]);
    expect(outcomeOf(progress)).toBe('completed_with_gaps');
  });

  it('keeps asked minus generated equal to what is missing', () => {
    const progress = progressOf(ASKED, ONLY_23);
    const missing = progress.gaps.reduce((sum, g) => sum + g.missing, 0);

    expect(progress.totalRequested - progress.totalGenerated).toBe(missing);
    expect(missing).toBe(5);
  });

  it('is never complete while one question is missing', () => {
    const oneShort = ALL_28.map((row, i) =>
      i === 0 ? { ...row, count: row.count - 1 } : row,
    );

    expect(outcomeOf(progressOf(ASKED, oneShort))).toBe('completed_with_gaps');
  });

  it('has failed when nothing was stored', () => {
    const progress = progressOf(ASKED, []);

    expect(progress).toMatchObject({ totalGenerated: 0, stored: 0 });
    expect(progress.gaps).toHaveLength(5);
    expect(outcomeOf(progress)).toBe('failed');
  });

  it('does not let a surplus in one cell hide a gap in another', () => {
    const lopsided = [
      stored('Error Handling', 'easy', 20),
      stored('Async/Await & Promises', 'medium', 4),
      stored('Async/Await & Promises', 'hard', 4),
    ];

    const progress = progressOf(ASKED, lopsided);

    // 28 are in the bank, but only 15 of them are what was asked for.
    expect(progress.stored).toBe(28);
    expect(progress.totalGenerated).toBe(15);
    expect(progress.gaps.map((g) => `${g.difficulty} ${g.missing}`)).toEqual([
      'medium 7',
      'hard 6',
    ]);
    expect(outcomeOf(progress)).toBe('completed_with_gaps');
  });

  it('has not failed when questions were stored, even at the wrong difficulty', () => {
    const progress = progressOf(
      [{ topicName: 'Wug', easy: 5, medium: 0, hard: 0 }],
      [stored('Wug', 'hard', 5)],
    );

    expect(progress.totalGenerated).toBe(0);
    expect(outcomeOf(progress)).toBe('completed_with_gaps');
  });

  it('reads topic and difficulty whatever their case or spacing', () => {
    const progress = progressOf(
      [{ topicName: 'Error Handling', easy: 2, medium: 0, hard: 0 }],
      [stored(' error  handling', 'Easy ', 2)],
    );

    expect(progress.gaps).toEqual([]);
  });

  it('counts questions of any difficulty toward an unspecified request', () => {
    const asked = [
      { topicName: 'Wug', easy: 0, medium: 0, hard: 0, unspecified: 10 },
    ];

    expect(
      progressOf(asked, [stored('Wug', 'easy', 6), stored('Wug', 'hard', 4)])
        .gaps,
    ).toEqual([]);
    expect(progressOf(asked, [stored('Wug', 'easy', 6)]).gaps).toEqual([
      {
        topicName: 'Wug',
        difficulty: null,
        requested: 10,
        generated: 6,
        missing: 4,
      },
    ]);
  });

  it('ignores questions of a topic the request did not ask for', () => {
    const progress = progressOf(ASKED, [
      ...ONLY_23,
      stored('Blint', 'easy', 9),
    ]);

    expect(progress.totalGenerated).toBe(23);
    expect(progress.stored).toBe(32);
  });
});

describe('generating the remaining questions', () => {
  const gaps = progressOf(ASKED, ONLY_23).gaps;

  it('asks for the gaps and nothing else', () => {
    const remaining = remainingOf(gaps);

    expect(remaining).toEqual([
      {
        topicName: 'Async/Await & Promises',
        easy: 0,
        medium: 0,
        hard: 1,
        unspecified: 0,
      },
      {
        topicName: 'Error Handling',
        easy: 0,
        medium: 0,
        hard: 4,
        unspecified: 0,
      },
    ]);
    expect(totalOf(remaining)).toBe(5);
  });

  it('builds a request with the options of the first one', () => {
    const original = {
      numberOfQuestions: 28,
      bloomsLevel: 'apply',
      learningObjectives: 'handle errors in async code',
      context: 'course notes',
      sourceAssessmentId: 15,
      questionCounts: { easy: 7, medium: 11, hard: 10 },
      topicConfigurations: [
        {
          topicName: 'Async/Await & Promises',
          topicDescription: 'promises',
          subtopics: ['await'],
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

    const payload = payloadFor(remainingOf(gaps), original);

    expect(payload).toMatchObject({
      numberOfQuestions: 5,
      bloomsLevel: 'apply',
      learningObjectives: 'handle errors in async code',
      context: 'course notes',
      sourceAssessmentId: 15,
    });
    expect(payload.topicConfigurations).toEqual([
      {
        topicName: 'Async/Await & Promises',
        topicDescription: 'promises',
        subtopics: ['await'],
        totalQuestions: 1,
        questionCounts: { easy: 0, medium: 0, hard: 1 },
      },
      {
        topicName: 'Error Handling',
        topicDescription: 'try and catch',
        subtopics: undefined,
        totalQuestions: 4,
        questionCounts: { easy: 0, medium: 0, hard: 4 },
      },
    ]);
    // The first request's overall counts do not describe this one.
    expect(payload.questionCounts).toBeUndefined();
  });

  it('asks for unspecified questions without naming a difficulty', () => {
    const payload = payloadFor(
      [{ topicName: 'Wug', easy: 0, medium: 0, hard: 0, unspecified: 4 }],
      request(),
    );

    expect(payload.topicConfigurations).toEqual([
      {
        topicName: 'Wug',
        topicDescription: 'lorp',
        subtopics: undefined,
        totalQuestions: 4,
      },
    ]);
  });
});

describe('the minimum an assessment sets', () => {
  // Design page 3: 28 short, in five cells.
  const SHORT = [
    { topicName: 'Async/Await & Promises', difficulty: 'medium', short: 4 },
    { topicName: 'Async/Await & Promises', difficulty: 'hard', short: 4 },
    { topicName: 'Error Handling', difficulty: 'easy', short: 7 },
    { topicName: 'Error Handling', difficulty: 'medium', short: 7 },
    { topicName: 'Error Handling', difficulty: 'hard', short: 6 },
  ] as const;

  it('is met by asking for exactly the shortage', () => {
    expect(belowMinimum(ASKED, [...SHORT])).toEqual([]);
  });

  it('is met by asking for more', () => {
    const more = ASKED.map((row) => ({ ...row, hard: row.hard + 5 }));

    expect(belowMinimum(more, [...SHORT])).toEqual([]);
  });

  it('is not met by one cell asking for less, and that cell is named', () => {
    const less = [ASKED[0], { ...ASKED[1], hard: 5 }];

    expect(belowMinimum(less, [...SHORT])).toEqual([
      {
        topicName: 'Error Handling',
        difficulty: 'hard',
        minimum: 6,
        requested: 5,
      },
    ]);
  });

  it('is not met by leaving a short topic out', () => {
    expect(belowMinimum([ASKED[1]], [...SHORT])).toHaveLength(2);
  });

  it('is not met by questions asked for at no particular difficulty', () => {
    const vague = [
      {
        topicName: 'Error Handling',
        easy: 0,
        medium: 0,
        hard: 0,
        unspecified: 50,
      },
      ASKED[0],
    ];

    expect(belowMinimum(vague, [...SHORT])).toHaveLength(3);
  });

  it('does not exist for an assessment that is short of nothing', () => {
    expect(belowMinimum([], [])).toEqual([]);
  });
});

describe('a request that has stopped making progress', () => {
  const now = new Date('2026-12-03T12:00:00.000Z');
  const at = (msAgo: number) => new Date(now.getTime() - msAgo).toISOString();

  it('is stale after half an hour with no job finishing', () => {
    expect(
      isStale({ status: 'generating', updatedAt: at(STALE_AFTER_MS + 1) }, now),
    ).toBe(true);
    expect(
      isStale({ status: 'generating', updatedAt: at(STALE_AFTER_MS) }, now),
    ).toBe(false);
  });

  it('is never stale once it has finished', () => {
    for (const status of ['completed', 'completed_with_gaps', 'failed']) {
      expect(isStale({ status, updatedAt: at(10 * STALE_AFTER_MS) }, now)).toBe(
        false,
      );
    }
  });
});
