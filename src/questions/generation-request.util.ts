import {
  GenerationStatus,
  RequestedCounts,
} from 'src/db/schema/generationRequest';
import { topicNameKey } from 'src/topic/topic-name.util';
import {
  GenerateQuestionsDto,
  GenerateTopicBatchJobPayload,
  TopicConfigurationDto,
} from './dto/generate-questions.dto';

/**
 * What a "Generate with AI" request asked for, and how much of it arrived.
 *
 * A request fans out into queue jobs, and each job may store fewer questions
 * than it was asked for. The rules for saying how the request went are here,
 * free of the queue and the database: they take what was asked and what the
 * bank now holds for the request, and nothing else. "Fewer questions than
 * requested is never shown as a plain success."
 */

const DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
type Difficulty = (typeof DIFFICULTIES)[number];

/**
 * The cognitive levels a request may name.
 *
 * The dialog offers the first four. The other two complete Bloom's taxonomy
 * and are accepted so a client that already sends them is not refused.
 */
export const COGNITIVE_LEVELS = [
  'remember',
  'understand',
  'apply',
  'analyze',
  'evaluate',
  'create',
] as const;

/** The most questions one request may ask for: fifty jobs of ten. */
export const MAX_QUESTIONS_PER_REQUEST = 500;

/** The longest course content a request may carry into the prompt. */
export const MAX_CONTEXT_LENGTH = 8000;

/** A request that has made no progress for this long is closed as it stands. */
export const STALE_AFTER_MS = 30 * 60 * 1000;

const isPositiveInt = (value: unknown) =>
  Number.isInteger(value) && (value as number) > 0;

/**
 * What is wrong with the parts of a request the generation dialog added.
 *
 * Only those parts: the fields that existed before are checked where they
 * always were, so a request made the old way is treated as it always was.
 */
export function requestProblems(payload: GenerateQuestionsDto): string[] {
  const problems: string[] = [];

  const level = payload.bloomsLevel;
  if (level !== undefined && level !== null && level !== '') {
    const known =
      typeof level === 'string' &&
      (COGNITIVE_LEVELS as readonly string[]).includes(
        level.trim().toLowerCase(),
      );
    if (!known) {
      problems.push(
        `bloomsLevel must be one of: ${COGNITIVE_LEVELS.join(', ')}.`,
      );
    }
  }

  const context = payload.context;
  if (context !== undefined && context !== null) {
    if (typeof context !== 'string') {
      problems.push('context must be text.');
    } else if (context.length > MAX_CONTEXT_LENGTH) {
      problems.push(
        `context must be at most ${MAX_CONTEXT_LENGTH} characters. It has ${context.length}.`,
      );
    }
  }

  for (const field of ['sourceAssessmentId', 'retryOfRequestId'] as const) {
    const value = payload[field];
    if (value !== undefined && value !== null && !isPositiveInt(value)) {
      problems.push(`${field} must be a positive integer.`);
    }
  }

  // Not being a list at all is refused where it always was, further on.
  const configurations = Array.isArray(payload.topicConfigurations)
    ? payload.topicConfigurations
    : [];
  // Stored on every question, in columns of these sizes. Too long, it was
  // refused only at the final save: after the paid rounds, and again on
  // each of the job's retries.
  const sized: Array<[string, unknown, number]> = [
    ['questionStyle', payload.questionStyle, 50],
    ['targetAudience', payload.targetAudience, 255],
    ...configurations.map((cfg, i): [string, unknown, number] => [
      `topicConfigurations[${i}].topicName`,
      cfg?.topicName,
      255,
    ]),
  ];
  for (const [field, value, max] of sized) {
    if (typeof value === 'string' && value.length > max) {
      problems.push(
        `${field} must be at most ${max} characters. It has ${value.length}.`,
      );
    }
  }

  const total = configurations.reduce(
    (sum, cfg) =>
      sum + (isPositiveInt(cfg?.totalQuestions) ? cfg.totalQuestions : 0),
    0,
  );
  if (total > MAX_QUESTIONS_PER_REQUEST) {
    problems.push(
      `A request may ask for at most ${MAX_QUESTIONS_PER_REQUEST} questions. This one asks for ${total}.`,
    );
  }
  return problems;
}

/** The request with its new fields tidied: one spelling of each. */
export function tidied(payload: GenerateQuestionsDto): GenerateQuestionsDto {
  const level = payload.bloomsLevel?.trim().toLowerCase();
  const context = payload.context?.trim();
  return {
    ...payload,
    bloomsLevel: level || undefined,
    context: context || undefined,
  };
}

/**
 * What the request's jobs ask for, as one row per topic.
 *
 * Read from the jobs rather than the request body, because the jobs are what
 * will run: they carry the topic as the org spells it and the counts each
 * batch was given. A topic asked for with no easy, medium or hard counts is
 * recorded as `unspecified`, the difficulty being left to the generator.
 */
export function requestedCountsOf(
  jobs: Array<
    Pick<
      GenerateTopicBatchJobPayload,
      'topic' | 'topicName' | 'count' | 'batchQuestionCounts'
    >
  >,
): RequestedCounts[] {
  const rows = new Map<string, RequestedCounts>();
  for (const job of jobs) {
    const topicName = job.topicName ?? job.topic;
    const key = topicNameKey(topicName);
    const row = rows.get(key) ?? {
      topicName,
      easy: 0,
      medium: 0,
      hard: 0,
      unspecified: 0,
    };
    const counts = job.batchQuestionCounts;
    if (counts) {
      for (const d of DIFFICULTIES) row[d] += counts[d] ?? 0;
    } else {
      row.unspecified = (row.unspecified ?? 0) + job.count;
    }
    rows.set(key, row);
  }
  return [...rows.values()];
}

export function totalOf(requested: RequestedCounts[]): number {
  return requested.reduce(
    (sum, r) => sum + r.easy + r.medium + r.hard + (r.unspecified ?? 0),
    0,
  );
}

/** Questions the bank holds for a request, for one topic and difficulty. */
export type StoredCount = {
  topicName: string;
  difficulty: string | null;
  count: number;
};

/** One thing a request asked for: a topic at a difficulty, or at any. */
export type ProgressCell = {
  topicName: string;
  /** null when the request named no difficulty for these questions. */
  difficulty: Difficulty | null;
  requested: number;
  /** How many of those arrived; never more than were asked for. */
  generated: number;
  missing: number;
};

export type Progress = {
  cells: ProgressCell[];
  gaps: ProgressCell[];
  totalRequested: number;
  /** Of what was asked for, how much arrived: requested minus missing. */
  totalGenerated: number;
  /** Every question the request added to the bank, asked for or not. */
  stored: number;
};

/**
 * How far a request has got, from what it asked for and what the bank holds.
 *
 * Each cell counts what arrived up to what it asked for, so the totals add
 * up to "23 of the 28 questions you asked for" and a surplus in one cell
 * cannot hide a gap in another.
 */
export function progressOf(
  requested: RequestedCounts[],
  stored: StoredCount[],
): Progress {
  const byTopic = new Map<string, Map<string, number>>();
  for (const row of stored) {
    const key = topicNameKey(row.topicName);
    const difficulty = (row.difficulty ?? '').trim().toLowerCase();
    if (!byTopic.has(key)) byTopic.set(key, new Map());
    const counts = byTopic.get(key)!;
    counts.set(difficulty, (counts.get(difficulty) ?? 0) + Number(row.count));
  }

  const cells: ProgressCell[] = [];
  const cell = (
    topicName: string,
    difficulty: Difficulty | null,
    asked: number,
    arrived: number,
  ) => {
    const generated = Math.max(0, Math.min(asked, arrived));
    cells.push({
      topicName,
      difficulty,
      requested: asked,
      generated,
      missing: asked - generated,
    });
    return generated;
  };

  for (const row of requested) {
    const counts = byTopic.get(topicNameKey(row.topicName)) ?? new Map();
    let left = [...counts.values()].reduce((sum, n) => sum + n, 0);
    for (const d of DIFFICULTIES) {
      if (row[d] > 0)
        left -= cell(row.topicName, d, row[d], counts.get(d) ?? 0);
    }
    if ((row.unspecified ?? 0) > 0) {
      cell(row.topicName, null, row.unspecified!, left);
    }
  }

  const totalRequested = cells.reduce((sum, c) => sum + c.requested, 0);
  const missing = cells.reduce((sum, c) => sum + c.missing, 0);
  return {
    cells,
    gaps: cells.filter((c) => c.missing > 0),
    totalRequested,
    totalGenerated: totalRequested - missing,
    stored: stored.reduce((sum, row) => sum + Number(row.count), 0),
  };
}

/**
 * How a request that has stopped running went.
 *
 * Failed means the bank gained nothing. Anything short of everything asked
 * for is "with gaps", however small the gap.
 */
export function outcomeOf(
  progress: Pick<Progress, 'gaps' | 'stored'>,
): Exclude<GenerationStatus, 'generating'> {
  if (progress.stored === 0) return 'failed';
  return progress.gaps.length === 0 ? 'completed' : 'completed_with_gaps';
}

/** The gaps as a request of their own: "Generate the remaining N". */
export function remainingOf(gaps: ProgressCell[]): RequestedCounts[] {
  const rows = new Map<string, RequestedCounts>();
  for (const gap of gaps) {
    const key = topicNameKey(gap.topicName);
    const row = rows.get(key) ?? {
      topicName: gap.topicName,
      easy: 0,
      medium: 0,
      hard: 0,
      unspecified: 0,
    };
    if (gap.difficulty === null) {
      row.unspecified = (row.unspecified ?? 0) + gap.missing;
    } else {
      row[gap.difficulty] += gap.missing;
    }
    rows.set(key, row);
  }
  return [...rows.values()];
}

/**
 * A request body that asks for exactly `requested`, with the options of an
 * earlier request: its cognitive level, objectives, course content, and each
 * topic's description and subtopics.
 */
export function payloadFor(
  requested: RequestedCounts[],
  original: GenerateQuestionsDto,
): GenerateQuestionsDto {
  const earlier = new Map(
    (original.topicConfigurations ?? []).map((cfg) => [
      topicNameKey(cfg.topicName),
      cfg,
    ]),
  );

  const topicConfigurations: TopicConfigurationDto[] = [];
  for (const row of requested) {
    const from = earlier.get(topicNameKey(row.topicName));
    const base = {
      topicName: row.topicName,
      topicDescription: from?.topicDescription ?? '',
      subtopics: from?.subtopics,
    };
    const named = row.easy + row.medium + row.hard;
    if (named > 0) {
      topicConfigurations.push({
        ...base,
        totalQuestions: named,
        questionCounts: { easy: row.easy, medium: row.medium, hard: row.hard },
      });
    }
    if ((row.unspecified ?? 0) > 0) {
      topicConfigurations.push({ ...base, totalQuestions: row.unspecified! });
    }
  }

  return {
    ...original,
    // Request-wide counts were for the whole of the earlier request; each
    // topic here carries its own.
    questionCounts: undefined,
    difficultyDistribution: undefined,
    topics: undefined,
    topicNames: undefined,
    topicConfigurations,
    numberOfQuestions: totalOf(requested),
  };
}

/**
 * Where a request asks for less than its assessment is short of.
 *
 * "You can raise any number, but not go below what the assessment needs."
 * Questions asked for at no particular difficulty do not count toward a
 * cell: nothing says they would land in it.
 */
export function belowMinimum(
  requested: RequestedCounts[],
  shortages: Array<{
    topicName: string;
    difficulty: Difficulty;
    short: number;
  }>,
): Array<{
  topicName: string;
  difficulty: Difficulty;
  minimum: number;
  requested: number;
}> {
  const byTopic = new Map(requested.map((r) => [topicNameKey(r.topicName), r]));
  return shortages
    .map((s) => ({
      topicName: s.topicName,
      difficulty: s.difficulty,
      minimum: s.short,
      requested: byTopic.get(topicNameKey(s.topicName))?.[s.difficulty] ?? 0,
    }))
    .filter((cell) => cell.requested < cell.minimum);
}

/** Whether a running request has gone too long without a job finishing. */
export function isStale(
  request: { status: string; updatedAt: string | Date },
  now: Date,
): boolean {
  return (
    request.status === 'generating' &&
    now.getTime() - new Date(request.updatedAt).getTime() > STALE_AFTER_MS
  );
}
