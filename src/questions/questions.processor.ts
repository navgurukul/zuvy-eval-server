import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  generateMcqPromptFromSpec,
  parseCoveragePlan,
  parseVerifierVerdict,
  planCoveragePrompt,
  verifyMcqAnswerPrompt,
} from 'src/ai-assessment/system_prompts/system_prompts';
import type { CoverageCell } from 'src/ai-assessment/system_prompts/system_prompts';
import {
  GenerationRefusedError,
  parseLlmMcq,
} from 'src/llm/llm_response_parsers/mcqParser';
import { LlmService } from 'src/llm/llm.service';
import { EmbeddingsService } from 'src/llm/embeddings.service';
import { VectorService } from 'src/vector/vector.service';
import { GenerateTopicBatchJobPayload } from './dto/generate-questions.dto';
import { QuestionsService } from './questions.service';
import { GenerationRequestsService } from './generation-requests.service';
import { shuffleMcqOptionOrder } from './mcq-option-shuffle.util';
import {
  describeQuestionText,
  findConceptRepeats,
  findDuplicateQuestions,
  findTemplateRepeats,
  isSemanticDuplicate,
} from './question-similarity.util';
import type { ExerciseLike } from './question-similarity.util';

const JOB_NAME = 'generate-topic-batch';
const QDRANT_QUESTIONS_COLLECTION = 'QUESTIONS';

/**
 * How many existing questions to show the model as "do not repeat these".
 *
 * The old SQL path sent up to 200 whole questions matched on an exact topic
 * name. Semantic neighbours are far more relevant per item, so a much smaller
 * set does more work for a fraction of the prompt.
 */
const DEDUPE_NEIGHBOURS = 40;

/**
 * How many of the topic's most recent questions to load alongside the
 * semantic neighbours.
 *
 * A 60-question request fans out to six independent jobs of ten. None of them
 * can see the others through the vector store: indexing runs off an outbox
 * poller, so a sibling batch inserted seconds ago is not searchable yet. The
 * recency list is the only path that sees those rows, which is why it now runs
 * alongside semantic retrieval instead of only as its fallback.
 */
const RECENT_TOPIC_QUESTIONS = 60;

/** Upper bound on existing questions pasted into the generation prompt. */
const MAX_EXISTING_TEXTS = 120;

/**
 * Neighbours to pull per generated question when checking it against the bank.
 *
 * Small on purpose. This search starts from the generated question itself, so
 * a true repeat ranks at or near the top; a wide net would only add texts the
 * token rules then reject, at the cost of a bigger id lookup.
 */
const BANK_NEIGHBOURS = 8;

/**
 * Verifier calls to keep in flight at once. Generation batches are ten
 * questions, so this finishes a batch in two waves without presenting a burst
 * large enough to trip provider rate limits.
 */
const VERIFY_CONCURRENCY = 5;

/**
 * Whether to take a second opinion on each keyed answer before storing it.
 *
 * On by default: shipping a question whose correct option is wrong is the
 * worst failure this service has, because it marks a correct student answer
 * wrong and the explanation then argues for the wrong option. It roughly
 * doubles the LLM cost of generation, so there is an escape hatch, but it
 * has to be set deliberately.
 */
const VERIFY_GENERATED_ANSWERS =
  String(process.env.VERIFY_GENERATED_ANSWERS ?? 'true').toLowerCase() !==
  'false';

/**
 * Which provider solves the verification question first.
 *
 * Defaults to the provider that did NOT generate the batch. Generation runs on
 * OpenAI, so asking OpenAI to re-check its own work shares its blind spots: a
 * question is keyed wrongly because of one specific mistake, and the model that
 * made it tends to make it again when re-solving. A different model family
 * fails differently, which is what makes the second opinion worth paying for.
 *
 * LlmService still falls back to the other provider, so if Gemini is
 * unconfigured or down this degrades to same-model checking rather than to no
 * checking. Set VERIFIER_PROVIDER=openai to pin it back to one provider.
 */
const VERIFIER_PROVIDER: 'openai' | 'genai' =
  String(process.env.VERIFIER_PROVIDER ?? 'genai').toLowerCase() === 'openai'
    ? 'openai'
    : 'genai';

/**
 * Whether a disagreement gets a third opinion before the question is dropped.
 *
 * On by default, and it is the difference between losing a question to a
 * genuine error and losing it to a careless check. A disagreement means one of
 * the two is wrong, not which, and the dissent has been measured wrong often
 * enough that acting on it alone is not safe: on one combination batch the
 * verifier answered 84 where the answer was 105, and gave the unconstrained
 * total for a question that named a required element.
 *
 * Costs one extra call per disagreement and nothing on the questions that
 * agree, so it is paid only where it changes an outcome.
 */
const TIEBREAK_ON_DISAGREEMENT =
  String(process.env.TIEBREAK_ON_DISAGREEMENT ?? 'true').toLowerCase() !==
  'false';

/**
 * How many times a job may regenerate to replace questions it dropped.
 *
 * A request for 60 questions must store 60, so a job that drops 3 asks for 3
 * more rather than storing 57. Rounds are bounded because the shortfall is not
 * guaranteed to shrink: a topic narrow enough that every new question repeats
 * an existing one would otherwise regenerate forever.
 *
 * Five is generous for the observed drop rate. A ten-question round losing two
 * needs one top-up of two, and that top-up would have to fail almost entirely
 * for a third round to be needed.
 */
const MAX_GENERATION_ROUNDS = Math.max(
  1,
  Number(process.env.MAX_GENERATION_ROUNDS ?? 5) || 5,
);

/**
 * How many spare questions a round asks for, over what it needs to keep.
 *
 * Set from the losses actually seen. A fifty-question request came back at 47
 * to 49 across several runs before the fairness checks existed, and those
 * checks only remove more, so a fifth again of the round is the margin that
 * covers an ordinary round's drops without a second one. The floor matters
 * most on a top-up of one or two, where a ratio alone rounds to nothing and
 * leaves the round with no cover at all.
 *
 * The cost is real and bounded: the spare questions are generated in the same
 * call, and only the ones that survive far enough to be verified cost a
 * verifier call. That is cheaper than the extra round it saves.
 */
const GENERATION_MARGIN_RATIO = Math.max(
  0,
  Number(process.env.GENERATION_MARGIN_RATIO ?? 0.2) || 0.2,
);
const GENERATION_MARGIN_MIN = Math.max(
  0,
  Number(process.env.GENERATION_MARGIN_MIN ?? 2) || 2,
);

/**
 * Longest coverage plan to ask for in one call.
 *
 * A plan covers the whole request, so a 200-question request would otherwise
 * ask for 200 cells in a single reply. Past this the list stops being a plan
 * and starts being padding, and the slices wrap instead.
 */
const PLAN_CELLS_MAX = 60;

/**
 * How long a request's shared coverage plan is kept.
 *
 * A request finishes in minutes, and a failing job exhausts its five retries
 * within a few more, so a day is a wide margin that still cleans up after
 * itself. A job arriving after it has expired simply plans again.
 */
const SHARED_PLAN_TTL_SECONDS = 24 * 60 * 60;

/** The two Redis commands the shared plan needs, so a test can fake them. */
type CoveragePlanStore = {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    expiry: 'EX',
    seconds: number,
    mode: 'NX',
  ): Promise<'OK' | null>;
};

/**
 * This batch's share of a plan covering the whole request.
 *
 * Contiguous rather than interleaved: a model asked to enumerate a subject
 * works outward from its fundamentals, so neighbouring cells are related and
 * distant ones are not. Giving each batch a contiguous run therefore puts the
 * batches in genuinely different parts of the topic, which is the point.
 *
 * Wraps when the plan is shorter than the request. A narrow topic honestly
 * has fewer cells than a large request has questions, and repeating a cell
 * with everything else still in force beats dropping the plan entirely.
 */
export function sliceCoverage(
  cells: CoverageCell[],
  batchIndex: number,
  batchCount: number,
  size: number,
): CoverageCell[] {
  if (!cells.length || size <= 0) return [];

  const per = Math.max(1, Math.ceil(cells.length / Math.max(1, batchCount)));
  const start = batchIndex * per;

  const out: CoverageCell[] = [];
  for (let i = 0; i < size; i++) {
    out.push(cells[(start + i) % cells.length]);
  }
  return out;
}

type DifficultyCounts = { easy: number; medium: number; hard: number };

const DIFFICULTIES: Array<keyof DifficultyCounts> = ['easy', 'medium', 'hard'];

/**
 * Spreads a margin across a difficulty mix, largest share first.
 *
 * The spare questions have to be spread the way the batch is, or the surplus
 * covers drops in one difficulty and not the others: a mix of 5 easy and 1
 * hard given all its margin as easy still ends a hard question short the
 * moment the hard one is dropped.
 */
function inflateCounts(
  counts: DifficultyCounts,
  margin: number,
): DifficultyCounts {
  const total = DIFFICULTIES.reduce((sum, d) => sum + counts[d], 0);
  if (total <= 0 || margin <= 0) return { ...counts };

  const inflated = { ...counts };
  let left = margin;

  // Proportional share first, then the remainder to the largest groups, so a
  // margin smaller than the number of difficulties still lands somewhere.
  for (const difficulty of DIFFICULTIES) {
    if (left <= 0) break;
    if (counts[difficulty] <= 0) continue;
    const share = Math.min(
      left,
      Math.floor((counts[difficulty] / total) * margin),
    );
    inflated[difficulty] += share;
    left -= share;
  }

  const bySize = [...DIFFICULTIES]
    .filter((d) => counts[d] > 0)
    .sort((a, b) => counts[b] - counts[a]);
  for (let i = 0; left > 0 && bySize.length; i++) {
    inflated[bySize[i % bySize.length]] += 1;
    left -= 1;
  }

  return inflated;
}

/** Null when no difficulty split was requested, so callers can skip the checks. */
function normalizeDifficultyCounts(
  source: { easy?: number; medium?: number; hard?: number } | undefined,
): DifficultyCounts | null {
  if (!source) return null;
  const counts: DifficultyCounts = {
    easy: source.easy ?? 0,
    medium: source.medium ?? 0,
    hard: source.hard ?? 0,
  };
  return counts.easy + counts.medium + counts.hard > 0 ? counts : null;
}

function countByDifficulty(
  items: Array<Record<string, any>>,
): DifficultyCounts {
  const counts: DifficultyCounts = { easy: 0, medium: 0, hard: 0 };
  items.forEach((q) => {
    const difficulty = String(q.difficulty ?? '')
      .trim()
      .toLowerCase() as keyof DifficultyCounts;
    if (DIFFICULTIES.includes(difficulty)) counts[difficulty] += 1;
  });
  return counts;
}

/**
 * What is still owed per difficulty.
 *
 * Replacing a dropped hard question with a hard question is the whole point:
 * asking only for "3 more" lets the model return three easy ones and quietly
 * change the shape of the assessment.
 */
function subtractDifficultyCounts(
  target: DifficultyCounts,
  have: DifficultyCounts,
): DifficultyCounts {
  return {
    easy: Math.max(0, target.easy - have.easy),
    medium: Math.max(0, target.medium - have.medium),
    hard: Math.max(0, target.hard - have.hard),
  };
}

/**
 * Takes as much of a generated batch as was actually asked for.
 *
 * Models miscount. Asked for ten they return eleven, or nine, or ten with the
 * difficulty mix a little off. None of that is worth failing a job over now
 * that the caller regenerates shortfalls: an extra question is dropped, a
 * missing one is requested again next round.
 *
 * With difficulty counts, questions are taken per difficulty until each is
 * satisfied, so the mix survives the trim - taking the first N by position
 * would let an over-long batch silently reshape it. Without counts, order is
 * all there is to go on.
 */
function selectToCounts(
  evaluations: Array<Record<string, any>>,
  need: number,
  needCounts: DifficultyCounts | null,
): Array<Record<string, any>> {
  if (!needCounts) return evaluations.slice(0, need);

  const remaining: DifficultyCounts = { ...needCounts };
  const picked: Array<Record<string, any>> = [];

  evaluations.forEach((q) => {
    const difficulty = String(q.difficulty ?? '')
      .trim()
      .toLowerCase() as keyof DifficultyCounts;
    if (DIFFICULTIES.includes(difficulty) && remaining[difficulty] > 0) {
      remaining[difficulty] -= 1;
      picked.push(q);
    }
  });

  return picked;
}

/**
 * Whether there is enough topic context to judge a question's relevance by.
 *
 * Topic names in this database are not reliably meaningful: alongside real
 * names there are numeric ones like "115" and several spellings of the same
 * subject. Asking a model "is this question about 115?" gets a confident no
 * for every question, which would drop an entire batch and fail the job.
 *
 * So relevance is only reviewed when the topic says something a reader could
 * act on: a name with letters in it, or a description or subtopics to fall
 * back on. Otherwise the review fields are not requested at all and the
 * verifier does only what it did before.
 */
export function reviewableTopic(
  name: string,
  description: string,
  subtopics: string[] | undefined,
): { name: string; description?: string; subtopics?: string[] } | null {
  const trimmedName = String(name ?? '').trim();
  const trimmedDescription = String(description ?? '').trim();
  const cleanSubtopics = (subtopics ?? [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);

  const nameIsMeaningful = /[a-z]{3}/i.test(trimmedName);
  if (!nameIsMeaningful && !trimmedDescription && !cleanSubtopics.length) {
    return null;
  }

  return {
    name: trimmedName || '(unnamed)',
    description: trimmedDescription || undefined,
    subtopics: cleanSubtopics.length ? cleanSubtopics : undefined,
  };
}

const OPTION_KEYS = ['1', '2', '3', '4'];
const VAGUE_OPTION = /^(all|none) of the above$/i;

@Processor('llm-generation')
export class QuestionsProcessor extends WorkerHost {
  private readonly logger = new Logger(QuestionsProcessor.name);

  constructor(
    private readonly llmService: LlmService,
    private readonly questionsService: QuestionsService,
    private readonly embeddingsService: EmbeddingsService,
    private readonly vectorService: VectorService,
    @Optional() private readonly requests?: GenerationRequestsService,
  ) {
    super();
  }

  override async process(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
    token?: string,
  ): Promise<void> {
    if (job.name === JOB_NAME) {
      try {
        await this.handleGenerateTopicBatch(job);
      } catch (error) {
        // A failed attempt that will be tried again has not ended the job.
        const lastAttempt =
          (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
        if (lastAttempt) await this.tellRequest(job, error);
        throw error;
      }
      await this.tellRequest(job);
      return;
    }
    throw new Error(`Unknown job name: ${job.name}`);
  }

  /**
   * Tells the generation request that this job has ended, so the request
   * can be closed when its last job is in.
   *
   * Never throws. The questions are already stored by now, and a job that
   * failed here would be run again and store them a second time.
   */
  private async tellRequest(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
    error?: unknown,
  ): Promise<void> {
    const requestId = job.data.generationRequestId;
    if (!requestId || !this.requests) return;
    try {
      await this.requests.jobFinished(requestId, error);
    } catch (err) {
      this.logger.error(
        `Job ${job.id}: could not record its end on generation request ${requestId}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /**
   * Structural checks the prompt asks for but nothing enforced until now.
   *
   * Same lesson as shuffleMcqOptionOrder: an instruction in a prompt is not a
   * guarantee, so anything mechanically checkable is checked in code. These
   * matter beyond tidiness - shuffleMcqOptionOrder silently skips a question
   * whose options are not exactly "1".."4", so a malformed item would be
   * stored unshuffled, and an out-of-range correctOption would key an option
   * that does not exist.
   *
   * Throws on a structural defect so the job retries, matching how the batch
   * size and difficulty checks already behave.
   */
  private assertWellFormedMcqs(
    evaluations: Array<Record<string, any>>,
    jobId: string | number | undefined,
  ): void {
    const problems: string[] = [];

    evaluations.forEach((q, index) => {
      const where = `question ${index + 1}`;
      const options = q.options;

      if (!options || typeof options !== 'object' || Array.isArray(options)) {
        problems.push(`${where}: options is not an object`);
        return;
      }

      const keys = Object.keys(options);
      if (
        keys.length !== OPTION_KEYS.length ||
        !OPTION_KEYS.every((k) => k in options)
      ) {
        problems.push(
          `${where}: options keys are [${keys.join(', ')}], expected 1-4`,
        );
        return;
      }

      const texts = OPTION_KEYS.map((k) => options[k]);
      if (texts.some((t) => typeof t !== 'string' || !t.trim())) {
        problems.push(`${where}: one or more options are empty`);
        return;
      }

      const normalized = texts.map((t) => t.trim().toLowerCase());
      if (new Set(normalized).size !== normalized.length) {
        problems.push(`${where}: duplicate option texts`);
      }

      const correct = Number(q.correctOption);
      if (
        !Number.isInteger(correct) ||
        !OPTION_KEYS.includes(String(correct))
      ) {
        problems.push(
          `${where}: correctOption is ${q.correctOption}, expected 1-4`,
        );
      }

      // Stylistic only: the prompt forbids these, but one slipping through
      // does not make the stored answer wrong, so it is not worth a retry.
      const vague = texts.filter((t) => VAGUE_OPTION.test(String(t).trim()));
      if (vague.length) {
        this.logger.warn(
          `Job ${jobId}: ${where} uses "${vague[0]}", which the prompt forbids.`,
        );
      }

      if (!q.solution || !String(q.solution).trim()) {
        this.logger.warn(
          `Job ${jobId}: ${where} came back with no written solution; the ` +
            `solve-before-answer check could not be applied to it.`,
        );
      }
    });

    if (problems.length) {
      throw new Error(
        `Malformed MCQs for job ${jobId} (${problems.length}/${evaluations.length}): ` +
          problems.slice(0, 5).join('; '),
      );
    }
  }

  /**
   * Second opinion on every keyed answer, from a model that cannot see the key.
   *
   * This is the only check in the pipeline that can catch a generator which
   * reasoned wrongly but consistently. assertWellFormedMcqs passes on a
   * confidently wrong answer, and the generator's own "self-validation pass"
   * is the same reasoning re-run, so it agrees with itself: the batch that
   * keyed 288 for a permutation question whose answer is 144 passed every
   * check that existed.
   *
   * Three outcomes, and the difference between the last two matters:
   *
   *   - verifier agrees          -> keep the question.
   *   - verifier picks another   -> drop it. One of the two models is wrong
   *                                 and we cannot tell which, so shipping it
   *                                 is a coin flip on a student's score.
   *   - verifier says "none"     -> drop it. This is the case where the right
   *                                 answer is missing from the options
   *                                 entirely, which a forced choice hides.
   *   - verifier unreadable/down -> KEEP it. An unavailable provider must not
   *                                 silently empty a batch; it degrades to the
   *                                 old behaviour and says so in the log.
   *
   * Dropping rather than re-keying is deliberate. Measurement put the verifier
   * itself at fault in a meaningful share of disagreements, so overwriting a
   * stored answer on one dissenting opinion would introduce its own errors.
   * Losing a question costs nothing a regeneration cannot replace.
   */
  /**
   * One more independent solve of the same question, for breaking a tie.
   *
   * Deliberately the same prompt and the same provider order as the first
   * check. What makes it a second opinion is that it is a separate sample, not
   * a different instruction: a re-solve lands on the same answer when the
   * question is clear and diverges when it is not, which is the signal worth
   * having. Returns null when it could not be read, so an outage leaves the
   * original verdict standing rather than silently rescuing every question.
   */
  /**
   * Asks the model what a batch should cover, before it writes anything.
   *
   * A topic name alone is not a plan. Fifty questions on "logarithm" with no
   * subtopics and no description came back as nine direct evaluations, seven
   * solve-for-the-argument and six simplify-a-sum: every answer correct, six
   * skills tested fifty times. Rejecting those afterwards cannot help much,
   * because on a narrow topic removal only empties the batch - the model has
   * to be given somewhere else to go before it writes.
   *
   * Skipped when subtopics were supplied, since that is the caller having
   * already said what to cover, and skipped when planning fails: a plan is an
   * improvement on generating blind, not a precondition for it.
   */
  /**
   * Plans what each question in this batch will cover, before any is written.
   *
   * Two things changed here, both from the same finding. A reviewer reported
   * that duplication fell sharply when the context fields were filled in by
   * hand - the fields were doing the planning - and that it returned as soon
   * as a topic name was all the service had. An instructor cannot be asked to
   * write a long brief every time, so the service plans for itself.
   *
   * Each planned cell is a pair: the sub-concept the question tests and the
   * exercise it asks for. Planning only the exercise, which is what this used
   * to do, leaves the subject matter free to repeat, and a batch then covers
   * one corner of a topic in seven different ways with every check passing.
   *
   * Sub-concepts named in the request are used as the first column. Naming
   * them used to switch planning off altogether, so the richest input produced
   * the least structure.
   *
   * The plan covers the whole request and this job takes its own slice, so the
   * five jobs of a fifty-question request work on different parts of the topic
   * instead of each planning the same ten cells.
   */
  private async planCoverage(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
    topicName: string,
    topicDescription: string,
    existingTexts: string[],
    count: number,
  ): Promise<CoverageCell[]> {
    const batchCount = Math.max(1, Number(job.data.batchCount ?? 1) || 1);
    const batchIndex = Math.min(
      batchCount - 1,
      Math.max(0, Number(job.data.batchIndex ?? 0) || 0),
    );
    const totalCount = Math.max(
      count,
      Number(job.data.totalCount ?? 0) || count,
    );

    // Capped so a very large request does not ask for a plan longer than the
    // model will hold together; the slice wraps when the plan runs short.
    const planSize = Math.min(totalCount, PLAN_CELLS_MAX);

    const draft = () =>
      this.draftCoveragePlan(
        job,
        topicName,
        topicDescription,
        existingTexts,
        planSize,
      );

    const { cells, source } =
      batchCount > 1
        ? await this.sharedCoveragePlan(job, draft)
        : { cells: await draft(), source: 'local' as const };

    if (!cells.length) {
      this.logger.warn(
        `Job ${job.id}: could not read a coverage plan for topic "${topicName}"; ` +
          `generating without one.`,
      );
      return [];
    }

    const how =
      source === 'shared'
        ? `using the request's shared plan of ${cells.length} cell(s)`
        : source === 'new'
          ? `planned ${cells.length} cell(s) and shared them with the request's other batches`
          : `planned ${cells.length} cell(s)`;

    const slice = sliceCoverage(cells, batchIndex, batchCount, count);
    this.logger.log(
      `Job ${job.id}: ${how} for topic "${topicName}" ` +
        `across ${batchCount} batch(es); batch ${batchIndex + 1} takes ` +
        `${slice.length}: ${slice.map((c) => `${c.subtopic}/${c.exercise}`).join('; ')}`,
    );
    return slice;
  }

  /** Asks the model for a coverage plan. Never throws; [] means "no plan". */
  private async draftCoveragePlan(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
    topicName: string,
    topicDescription: string,
    existingTexts: string[],
    planSize: number,
  ): Promise<CoverageCell[]> {
    const prompt = planCoveragePrompt({
      topic: topicName,
      topicDescription,
      subtopics: job.data.subtopics,
      learningObjectives: job.data.learningObjectives,
      targetAudience: job.data.targetAudience,
      count: planSize,
      existingQuestions: existingTexts,
    });

    try {
      const response = await this.llmService.generateCompletion(prompt);
      return parseCoveragePlan(response?.text);
    } catch (err) {
      this.logger.warn(
        `Job ${job.id}: coverage planning failed for topic "${topicName}", ` +
          `generating without a plan: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return [];
    }
  }

  /**
   * One coverage plan for the whole request, shared by every batch in it.
   *
   * Each batch used to draft the request's plan itself and take its own slice.
   * Two drafts of one topic are never the same list, so the slices of two
   * different lists overlapped: a thirty-question request on trees had its
   * first batch plan "apply a traversal to a given tree" and its second plan
   * "apply a traversal to a tree diagram", and six of its first twenty planned
   * questions landed on traversals. The duplicate checks were left cleaning up
   * after a plan that should never have overlapped.
   *
   * Now the first batch to run drafts the plan and stores it, and every other
   * batch of the request reads that same plan. Slices of one list are disjoint
   * ranges by construction, so two batches cannot be handed the same cell.
   *
   * Stored in Redis, which BullMQ already holds a connection to, under the
   * request's planId and only if no plan is there yet, so two batches racing
   * cannot both store one: the loser reads the winner's. Kept for a day,
   * which outlasts every retry a job can make. An empty draft is not stored,
   * so a failed draft does not stop the next batch from trying.
   *
   * Never fails a job. With no planId - a job enqueued before this existed -
   * no Redis, or any Redis error, the batch plans for itself exactly as it
   * did before.
   */
  private async sharedCoveragePlan(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
    draft: () => Promise<CoverageCell[]>,
  ): Promise<{ cells: CoverageCell[]; source: 'shared' | 'new' | 'local' }> {
    const planId = job.data.planId?.trim();
    const store = planId ? await this.planStore() : null;
    if (!planId || !store) {
      return { cells: await draft(), source: 'local' };
    }

    const key = `${process.env.BULLMQ_PREFIX || 'zuvy-eval'}:coverage-plan:${planId}`;
    const warn = (what: string, err: unknown) =>
      this.logger.warn(
        `Job ${job.id}: could not ${what} the shared coverage plan, planning for this ` +
          `batch alone: ${err instanceof Error ? err.message : String(err)}`,
      );

    try {
      const stored = parseCoveragePlan(await store.get(key));
      if (stored.length) return { cells: stored, source: 'shared' };
    } catch (err) {
      warn('read', err);
      return { cells: await draft(), source: 'local' };
    }

    const cells = await draft();
    if (!cells.length) return { cells, source: 'local' };

    try {
      const stored = await store.set(
        key,
        JSON.stringify({ plan: cells }),
        'EX',
        SHARED_PLAN_TTL_SECONDS,
        'NX',
      );
      if (stored === null) {
        // Another batch stored its draft first. Use that one, so every slice
        // of the request still comes from a single list.
        const theirs = parseCoveragePlan(await store.get(key));
        if (theirs.length) return { cells: theirs, source: 'shared' };
      }
    } catch (err) {
      warn('store', err);
      return { cells, source: 'local' };
    }

    return { cells, source: 'new' };
  }

  /**
   * The Redis connection BullMQ already holds for this worker, or null when
   * there is no running worker - in a unit test, say. Separate so a test can
   * replace it with an in-memory store.
   */
  private async planStore(): Promise<CoveragePlanStore | null> {
    try {
      const worker = this.worker;
      if (!worker) return null;
      return (await worker.client) as unknown as CoveragePlanStore;
    } catch {
      return null;
    }
  }

  private async solveIndependently(
    prompt: string,
    index: number,
    jobId: string | number | undefined,
  ): Promise<ReturnType<typeof parseVerifierVerdict>> {
    try {
      const response = await this.llmService.generateCompletionPreferring(
        VERIFIER_PROVIDER,
        prompt,
      );
      return parseVerifierVerdict(response?.text);
    } catch (err) {
      this.logger.warn(
        `Job ${jobId}: tie-break call failed for question ${index + 1}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return null;
    }
  }

  private async verifyKeyedAnswers(
    candidates: Array<{ q: Record<string, any>; index: number }>,
    jobId: string | number | undefined,
    topic?: { name: string; description?: string; subtopics?: string[] } | null,
  ): Promise<Set<number>> {
    const rejected = new Set<number>();
    if (!candidates.length) return rejected;

    let unreadable = 0;
    let difficultyMismatches = 0;

    const verifyOne = async ({
      q,
      index,
    }: {
      q: Record<string, any>;
      index: number;
    }) => {
      const prompt = verifyMcqAnswerPrompt({
        question: String(q.question ?? ''),
        options: q.options as Record<string, string>,
        topic: topic ?? undefined,
      });

      let verdict: ReturnType<typeof parseVerifierVerdict> = null;
      try {
        const response = await this.llmService.generateCompletionPreferring(
          VERIFIER_PROVIDER,
          prompt,
        );
        verdict = parseVerifierVerdict(response?.text);
      } catch (err) {
        this.logger.warn(
          `Job ${jobId}: verifier call failed for question ${index + 1}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }

      if (!verdict) {
        // No signal. Keep the question rather than fail open in the
        // destructive direction.
        unreadable += 1;
        return;
      }

      const keyed = Number(q.correctOption);

      // Whether the question is answerable at all, asked before whether the
      // stored answer is right.
      //
      // Both of these are invisible to the answer check, because in both the
      // keyed option can be one a reasonable person would choose. They are
      // still broken questions: the first has no single answer to key, and the
      // second marks a student wrong for picking an option that is correct.
      //
      // Confirmed by a second solve before acting. One reviewer calling a
      // question unfair is a claim, not a finding, and dropping on it alone
      // would cost sound questions in a batch that already struggles to reach
      // its count. Only a defect two independent solves agree on is acted on,
      // and the second call is paid for only when the first one complains.
      const illPosed =
        verdict.answerIsForced === false
          ? 'no-unique-answer'
          : verdict.correctOptionCount !== null && verdict.correctOptionCount > 1
            ? 'multiple-correct-options'
            : null;

      if (illPosed) {
        const confirm = TIEBREAK_ON_DISAGREEMENT
          ? await this.solveIndependently(prompt, index, jobId)
          : null;

        const agrees =
          illPosed === 'no-unique-answer'
            ? confirm?.answerIsForced === false
            : (confirm?.correctOptionCount ?? 0) > 1;

        if (confirm && agrees) {
          rejected.add(index);
          this.logger.warn(
            `[generation-rejected] job=${jobId} question=${index + 1} reason=${illPosed} ` +
              `keyed=${keyed} correctOptions=${verdict.correctOptionCount ?? '?'} ` +
              `verifierAnswer=${JSON.stringify(verdict.computedAnswer)} ` +
              `question=${JSON.stringify(String(q.question ?? '').slice(0, 120))}`,
          );
          return;
        }

        this.logger.log(
          `Job ${jobId}: question ${index + 1} was called ${illPosed} by one check and ` +
            `kept, because a second solve did not agree.`,
        );
      }

      if (verdict.correctOption !== keyed) {
        // Two sources disagree and neither is reliable enough to decide alone,
        // so ask a third and let the majority settle it.
        //
        // Deciding on one dissent was costing good questions. Checked by hand
        // against a combination batch, the verifier was the one in the wrong
        // on several: it answered 84 where C(9,4) - C(7,2) = 105, and returned
        // C(12,5) in full for a question that required a particular book, the
        // constraint dropped entirely. Every one of those took a sound
        // question out of the batch.
        //
        // The generator's key is the first vote, this verdict the second. A
        // third solve breaks the tie:
        //
        //   third agrees with the key      -> keep, the verifier was the odd
        //                                     one out
        //   third agrees with the verifier -> drop, two independent solves
        //                                     say the key is wrong
        //   third says something else      -> drop, nobody agrees and the
        //                                     question cannot be trusted
        //
        // Only disagreements pay for the extra call, and dropping still never
        // re-keys a question: a majority is enough to distrust a stored answer
        // and not enough to overwrite one.
        const second = TIEBREAK_ON_DISAGREEMENT
          ? await this.solveIndependently(prompt, index, jobId)
          : null;

        const describeVerdict = (v: typeof verdict) =>
          v?.correctOption === null ? 'none' : String(v?.correctOption ?? '?');

        if (second && second.correctOption === keyed) {
          this.logger.log(
            `Job ${jobId}: question ${index + 1} kept on a tie-break; the first check said ` +
              `${describeVerdict(verdict)} and a second solve agreed with the stored answer ` +
              `${keyed}.`,
          );
        } else {
          rejected.add(index);
          const reason =
            verdict.correctOption === null
              ? 'no-correct-option'
              : 'answer-disagreement';
          this.logger.warn(
            `[generation-rejected] job=${jobId} question=${index + 1} reason=${reason} ` +
              `keyed=${keyed} verifier=${describeVerdict(verdict)} ` +
              `tiebreak=${second ? describeVerdict(second) : 'unavailable'} ` +
              `verifierAnswer=${JSON.stringify(verdict.computedAnswer)} ` +
              `question=${JSON.stringify(String(q.question ?? '').slice(0, 120))}`,
          );
          return;
        }
      }

      // A question about a different subject than the one requested is a
      // defect the same way a wrong answer is: the assessment stops measuring
      // what it claims to. Only an explicit false drops it, so a model that
      // omits the field leaves the question alone.
      if (verdict.onTopic === false) {
        rejected.add(index);
        this.logger.warn(
          `[generation-rejected] job=${jobId} question=${index + 1} reason=off-topic ` +
            `topic=${JSON.stringify(topic?.name ?? '')} ` +
            `question=${JSON.stringify(String(q.question ?? '').slice(0, 120))}`,
        );
        return;
      }

      // Difficulty is counted, never enforced, and deliberately not logged per
      // question.
      //
      // A model that has just solved a question finds it easy, so it calls
      // almost everything easy: a real statistics batch had seven of ten
      // medium and hard questions reported as easy, one warning each. That is
      // noise, and noise in a log is worse than silence because it buries the
      // rejection lines that do need acting on. One count per batch says the
      // same thing and stays readable.
      const labelled = String(q.difficulty ?? '')
        .trim()
        .toLowerCase();
      if (verdict.difficulty && labelled && verdict.difficulty !== labelled) {
        difficultyMismatches += 1;
      }
    };

    // Fixed-size pool rather than Promise.all over the whole batch, so a
    // larger batch size later cannot turn into a burst of parallel calls.
    let next = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(VERIFY_CONCURRENCY, candidates.length) },
        async () => {
          while (true) {
            const cursor = next++;
            if (cursor >= candidates.length) return;
            await verifyOne(candidates[cursor]);
          }
        },
      ),
    );

    if (unreadable) {
      this.logger.warn(
        `Job ${jobId}: ${unreadable}/${candidates.length} question(s) could not be verified ` +
          `(provider unavailable or unreadable reply); those were kept unverified.`,
      );
    }

    if (difficultyMismatches) {
      this.logger.log(
        `Job ${jobId}: the reviewer would have labelled ` +
          `${difficultyMismatches}/${candidates.length} question(s) at a different difficulty. ` +
          `Recorded only; the generator's label is what is stored.`,
      );
    }

    return rejected;
  }

  /**
   * Checks each generated question against the whole question bank.
   *
   * The existing-questions list pasted into the prompt is capped, so comparing
   * against it only proves a question does not repeat one of those. In a bank
   * with thousands of questions on a topic, a repeat of any question outside
   * that window was invisible - the prompt never saw it and neither did the
   * batch-level comparison.
   *
   * This closes that by searching from the generated question itself rather
   * than from the topic: embed what the model actually wrote, pull its nearest
   * neighbours out of the vector store, and run the same deterministic
   * comparison used inside a batch. Searching per question is what makes the
   * whole bank reachable; searching per topic returns the same neighbourhood
   * every time regardless of what was generated.
   *
   * The vector score itself is deliberately not used as the threshold. Score
   * semantics differ between the Qdrant and OpenSearch backends, so the store
   * is used only to narrow the field and the accept/reject decision stays with
   * the token rules, which behave identically either way.
   *
   * Fails open: a vector store outage logs and returns no duplicates rather
   * than failing the job or emptying the batch.
   */
  private async findBankDuplicates(
    candidates: Array<{ q: Record<string, any>; index: number }>,
    orgId: number | undefined,
    jobId: string | number | undefined,
    /**
     * Filled in with the vector used for each candidate, so the concept check
     * can group the batch without embedding it a second time. Left empty when
     * embedding fails, which is what tells the caller to skip that check.
     */
    vectorsOut?: number[][],
  ): Promise<Map<number, string>> {
    const found = new Map<number, string>();
    if (!candidates.length) return found;

    let vectors: number[][];
    try {
      vectors = await this.embeddingsService.embedMany(
        candidates.map(({ q }) => String(q.question ?? '')),
      );
      if (vectorsOut) vectors.forEach((v, i) => (vectorsOut[i] = v));
    } catch (err) {
      this.logger.warn(
        `Job ${jobId}: could not embed generated questions, skipping the ` +
          `bank-wide duplicate check: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return found;
    }

    const checkOne = async (cursor: number) => {
      const { q, index } = candidates[cursor];
      const queryVector = vectors[cursor];
      if (!queryVector?.length) return;

      let neighbourTexts: string[];
      try {
        const hits = await this.vectorService.search({
          collectionName: QDRANT_QUESTIONS_COLLECTION,
          queryVector,
          limit: BANK_NEIGHBOURS,
        });
        const ids = hits
          .map((h) => Number(h.payload?.questionId ?? h.id))
          .filter((id) => Number.isFinite(id));
        if (!ids.length) return;

        // The vector store carries no orgId, so tenant scoping happens here.
        neighbourTexts = await this.questionsService.getQuestionTextsByIds(
          ids,
          orgId,
        );
      } catch (err) {
        this.logger.warn(
          `Job ${jobId}: bank duplicate lookup failed for question ${index + 1}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
        return;
      }

      // Wording first: free, and it catches the obvious restatements.
      const verdicts = findDuplicateQuestions([q], neighbourTexts);
      if (verdicts.length) {
        found.set(index, verdicts[0].reason);
        this.logger.warn(
          `[generation-rejected] job=${jobId} question=${index + 1} reason=duplicate-in-bank ` +
            `similarity=${verdicts[0].similarity.toFixed(2)} ` +
            `detail=${JSON.stringify(verdicts[0].reason)}`,
        );
        return;
      }

      // Then meaning, which is what catches a paraphrase sharing no wording -
      // the case that dominates on conceptual topics. Embedding the
      // neighbours costs one more call per question and is the only way to
      // compare them like for like: the store's own score is not comparable
      // across the Qdrant and OpenSearch backends, so the decision cannot be
      // built on it.
      if (!neighbourTexts.length) return;

      let neighbourVectors: number[][];
      try {
        neighbourVectors =
          await this.embeddingsService.embedMany(neighbourTexts);
      } catch (err) {
        this.logger.warn(
          `Job ${jobId}: could not embed bank neighbours for question ${index + 1}, ` +
            `wording check only: ` +
            (err instanceof Error ? err.message : String(err)),
        );
        return;
      }

      const self = describeQuestionText(String(q.question ?? ''));
      for (let i = 0; i < neighbourTexts.length; i++) {
        const similarity = isSemanticDuplicate(
          self,
          describeQuestionText(neighbourTexts[i]),
          queryVector,
          neighbourVectors[i] ?? [],
        );
        if (similarity === null) continue;

        const reason =
          `means the same as a question already in the bank: ` +
          `"${neighbourTexts[i].slice(0, 80)}"`;
        found.set(index, reason);
        this.logger.warn(
          `[generation-rejected] job=${jobId} question=${index + 1} reason=paraphrase-in-bank ` +
            `cosine=${similarity.toFixed(3)} detail=${JSON.stringify(reason)}`,
        );
        return;
      }
    };

    // Paraphrases of each other inside this one batch, before any of them are
    // compared with the bank. The vectors are already in hand, so this costs
    // nothing, and it closes the same gap the token rules leave: two questions
    // generated seconds apart phrased entirely differently.
    //
    // The earlier of any pair is kept, matching findDuplicateQuestions, so a
    // batch never loses both copies of a question.
    for (let i = 0; i < candidates.length; i++) {
      if (found.has(candidates[i].index)) continue;
      const a = describeQuestionText(String(candidates[i].q.question ?? ''));

      for (let j = i + 1; j < candidates.length; j++) {
        if (found.has(candidates[j].index)) continue;
        const b = describeQuestionText(String(candidates[j].q.question ?? ''));

        const similarity = isSemanticDuplicate(
          a,
          b,
          vectors[i] ?? [],
          vectors[j] ?? [],
        );
        if (similarity === null) continue;

        const reason = `means the same as an earlier question in this batch: "${a.text.slice(0, 80)}"`;
        found.set(candidates[j].index, reason);
        this.logger.warn(
          `[generation-rejected] job=${jobId} question=${candidates[j].index + 1} ` +
            `reason=paraphrase-in-batch cosine=${similarity.toFixed(3)} ` +
            `detail=${JSON.stringify(reason)}`,
        );
      }
    }

    let next = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(VERIFY_CONCURRENCY, candidates.length) },
        async () => {
          while (true) {
            const cursor = next++;
            if (cursor >= candidates.length) return;
            if (found.has(candidates[cursor].index)) continue;
            await checkOne(cursor);
          }
        },
      ),
    );

    return found;
  }

  /**
   * Nearest existing questions by meaning, for the "do not repeat these" block.
   *
   * Deliberately unfiltered by topic. Topic names in this database are heavily
   * fragmented ("Time and Distance" vs "Time And Distance", four spellings of
   * Function and Scopes, topics named "115"), so the exact-match SQL lookup
   * this replaces retrieves nothing at all for a fragmented topic. Similarity
   * crosses those variants, which is the whole point.
   *
   * Returns null on any failure so the caller can fall back rather than fail a
   * generation job because the vector store is unavailable.
   */
  private async findSimilarQuestionTexts(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
    topicName: string,
    topicDescription: string,
    orgId: number | undefined,
  ): Promise<string[] | null> {
    try {
      const queryText = [
        topicName,
        topicDescription,
        ...(Array.isArray(job.data.subtopics) ? job.data.subtopics : []),
        job.data.focusAreas ?? '',
        job.data.learningObjectives ?? '',
      ]
        .filter(Boolean)
        .join(' ');

      if (!queryText.trim()) return null;

      const queryVector = await this.embeddingsService.embed(queryText);
      const hits = await this.vectorService.search({
        collectionName: QDRANT_QUESTIONS_COLLECTION,
        queryVector,
        limit: DEDUPE_NEIGHBOURS,
      });

      const ids = hits
        .map((h) => Number(h.payload?.questionId ?? h.id))
        .filter((id) => Number.isFinite(id));

      if (!ids.length) return null;

      // The vector store carries no orgId, so tenant scoping happens here.
      return await this.questionsService.getQuestionTextsByIds(ids, orgId);
    } catch (err) {
      this.logger.warn(
        `Job ${job.id}: semantic dedupe lookup failed, falling back to topic-name match: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return null;
    }
  }

  /**
   * One generate-and-filter pass. Returns only the questions worth storing.
   *
   * The checks fall into two kinds and they fail differently:
   *
   *   - Contract breaches (unparseable reply, wrong batch size, wrong
   *     difficulty mix) throw. The model was asked for something specific and
   *     did not deliver it, so the whole round is suspect.
   *   - Quality failures (duplicate, disagreed answer) drop one question and
   *     return the rest. The caller regenerates the difference.
   */
  private async generateFilteredRound(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
    ctx: {
      topicName: string;
      topicDescription: string;
      orgId: number | undefined;
    },
    need: number,
    needCounts: DifficultyCounts | null,
    /**
     * Last chance to reach the count, so preferences give way to it.
     *
     * Variety and the difficulty mix are both things worth having and neither
     * is worth returning a short batch for. Holding out for them on the final
     * round spends it and ends with fewer questions than asked for, which is
     * the outcome both were meant to improve on.
     */
    relaxPreferences: boolean,
    avoidExercises: ExerciseLike[],
    /**
     * One planned cell per question in this batch - the sub-concept it tests
     * and the exercise it asks for. Empty when planning failed.
     */
    coverage: CoverageCell[],
  ): Promise<Array<Record<string, any>>> {
    const { topicName, topicDescription, orgId } = ctx;
    const avoidTexts = avoidExercises.map((e) => e.question);

    // Ask for more than the round needs, and let the surplus absorb the
    // round's own losses.
    //
    // Every quality check here removes questions, so a round that asks for
    // exactly what it needs can only come back short, and the shortfall costs
    // another full round: another generation call, another set of verifier
    // calls, and one of the few rounds available. Five rounds of that still
    // ended at 47 to 49 of 50 often enough for a tester to file it twice.
    //
    // The surplus is cheaper than the round it replaces, and it is the reason
    // the stricter checks added alongside it do not make the count worse. What
    // is not needed is trimmed at the end rather than at the start - trimming
    // first, which is what used to happen, threw away the very questions that
    // would have covered the drops.
    const margin = Math.max(
      GENERATION_MARGIN_MIN,
      Math.ceil(need * GENERATION_MARGIN_RATIO),
    );
    const ask = need + margin;
    const askCounts = needCounts ? inflateCounts(needCounts, margin) : null;

    const prompt = generateMcqPromptFromSpec(
      {
        ...job.data,
        topic: topicName,
        topicName,
        topicDescription,
        count: ask,
        batchQuestionCounts: askCounts ?? undefined,
        // Wrapped to the number this round asks for, which is larger than
        // the count because of the margin, and smaller on a top-up.
        coverage: coverage.length
          ? sliceCoverage(coverage, 0, 1, ask)
          : undefined,
      },
      avoidTexts.slice(0, MAX_EXISTING_TEXTS),
    );

    const aiResponse = await this.llmService.generateCompletion(prompt);
    if (!aiResponse?.text) {
      throw new Error(
        'LLM returned no response (rate limit or provider down). Job will retry with backoff.',
      );
    }

    let evaluations: Array<Record<string, any>>;
    try {
      const parsed = await parseLlmMcq(aiResponse.text);
      evaluations = (parsed.evaluations ?? []) as Array<Record<string, any>>;
    } catch (err) {
      if (err instanceof GenerationRefusedError) {
        // A refusal is information, not a fault: the topic has run out of
        // questions it can write that are not repeats of the do-not-repeat
        // list. Returning nothing lets the caller decide, rather than killing
        // a job that may already hold most of its batch.
        this.logger.warn(
          `Job ${job.id}: model declined to generate ${need} more question(s) for topic ` +
            `"${topicName}": ${err.reason}`,
        );
        return [];
      }
      throw err;
    }
    this.assertWellFormedMcqs(evaluations, job.id);

    if (!evaluations.length) {
      // Nothing usable came back at all. Unlike a miscount, there is nothing to
      // salvage and nothing for the caller to top up, so the job retries.
      throw new Error(
        `No questions returned for job ${job.id}; the reply parsed but was empty.`,
      );
    }

    // A miscount is not a failure any more.
    //
    // This used to throw, which cost the whole job: a batch of ten coming back
    // as eleven burned a BullMQ attempt and an exponential backoff, and a real
    // job spent four attempts and about two minutes on a single extra
    // question. The top-up loop that now wraps this round makes that pointless
    // - too few is exactly what it exists to fix, and too many only needs
    // trimming.
    //
    // Selection is by difficulty rather than by position, so trimming an
    // over-long batch cannot quietly change the easy/medium/hard mix that was
    // asked for.
    const selected = selectToCounts(evaluations, ask, askCounts);

    if (selected.length !== evaluations.length) {
      this.logger.log(
        `Job ${job.id}: model returned ${evaluations.length} question(s) for a request of ` +
          `${ask}; keeping ${selected.length} that fit the requested difficulty mix.`,
      );
    }

    const dropped = new Map<number, string>();

    // Given the whole records, not just their text: the exercise fingerprint
    // compares numbers in against answer out, so it needs the options and the
    // keyed answer that a bare question string does not carry.
    findDuplicateQuestions(selected, avoidExercises).forEach((d) => {
      dropped.set(
        d.index,
        `duplicate (similarity ${d.similarity.toFixed(2)}): ${d.reason}`,
      );
      this.logger.warn(
        `[generation-rejected] job=${job.id} question=${d.index + 1} reason=duplicate ` +
          `similarity=${d.similarity.toFixed(2)} detail=${JSON.stringify(d.reason)}`,
      );
    });

    // Variety, which is a different question from duplication. A batch can
    // contain no repeats and still practise one exercise seven times with the
    // numbers changed; the numeric guard that keeps "arrange 3 books" apart
    // from "arrange 5 books" is exactly what lets that through.
    //
    // Skipped on the final round. A narrow topic has genuinely few exercises,
    // so enforcing variety to the end guarantees a short batch on exactly the
    // topics where the count is hardest to reach. Every earlier round pushes
    // for variety; the last one takes what it can get.
    //
    // Only this preference gives way. The exact-duplicate check above is not a
    // preference and is never relaxed: needing to fill a batch is a reason to
    // accept a third question of a kind, never a reason to accept the same
    // question twice.
    const templateRepeats = relaxPreferences
      ? []
      : findTemplateRepeats(selected, avoidExercises);

    templateRepeats.forEach((t) => {
      dropped.set(t.index, `template repeat: ${t.reason}`);
      this.logger.warn(
        `[generation-rejected] job=${job.id} question=${t.index + 1} reason=template-repeat ` +
          `similarity=${t.similarity.toFixed(2)} detail=${JSON.stringify(t.reason)}`,
      );
    });

    const survivors = () =>
      selected
        .map((q, index) => ({ q, index }))
        .filter(({ index }) => !dropped.has(index));

    // Against the whole bank, not just the questions shown to the model.
    // Runs before verification so a repeat is dropped without paying for a
    // second opinion on it.
    const remaining = survivors();
    const vectors: number[][] = [];
    const bankDuplicates = await this.findBankDuplicates(
      remaining,
      orgId,
      job.id,
      vectors,
    );
    bankDuplicates.forEach((reason, index) => {
      dropped.set(index, `duplicate in bank: ${reason}`);
    });

    // One concept must not take over a batch.
    //
    // The variety check above groups by wording with the numbers removed, so
    // it sees one exercise restated over different data and nothing else. A
    // concept asked six different ways escapes it completely: two questions
    // can test exactly the same skill and share almost no words. That is what
    // a reviewer found in a fifty-question batch, and every wording check had
    // passed it.
    //
    // Grouping by meaning is the only way to see that, and it is also what
    // makes this check work on every subject rather than on numeric ones: it
    // reads no numbers and knows nothing about the topic.
    //
    // Reuses the vectors the bank check just embedded, so it costs nothing
    // extra, and is skipped when embedding failed or when this is the last
    // round - it is a preference, like the wording check, and preferences give
    // way to the count.
    if (!relaxPreferences && vectors.length) {
      const conceptItems = remaining
        .map(({ q, index }, cursor) => ({
          question: String(q.question ?? ''),
          vector: vectors[cursor] ?? [],
          index,
        }))
        .filter((item) => !dropped.has(item.index));

      findConceptRepeats(conceptItems).forEach((c) => {
        const index = conceptItems[c.index]?.index;
        if (index === undefined) return;
        dropped.set(index, `concept repeat: ${c.reason}`);
        this.logger.warn(
          `[generation-rejected] job=${job.id} question=${index + 1} reason=concept-repeat ` +
            `similarity=${c.similarity.toFixed(2)} detail=${JSON.stringify(c.reason)}`,
        );
      });
    }

    if (VERIFY_GENERATED_ANSWERS) {
      // Returns original indices within this round, so the log lines and this
      // map agree on which question is which.
      const rejected = await this.verifyKeyedAnswers(
        survivors(),
        job.id,
        reviewableTopic(topicName, topicDescription, job.data.subtopics),
      );
      rejected.forEach((index) => {
        dropped.set(index, 'answer verification');
      });
    }

    if (dropped.size > 0) {
      this.logger.warn(
        `Job ${job.id}: dropped ${dropped.size}/${selected.length} generated question(s) ` +
          `for topic "${topicName}". See the [generation-rejected] lines above for each reason.`,
      );
    }

    // Trimmed back to what the round actually needed, now that the checks have
    // had their say. Selecting by difficulty rather than by position keeps the
    // easy/medium/hard mix the caller asked for, so the surplus cannot quietly
    // skew it.
    return selectToCounts(
      selected.filter((_, index) => !dropped.has(index)),
      need,
      needCounts,
    );
  }

  private async handleGenerateTopicBatch(
    job: Job<GenerateTopicBatchJobPayload, void, string>,
  ) {
    try {
      const { topic, count, levelId, orgId } = job.data;
      const attempt = (job.attemptsMade ?? 0) + 1;

      const resolved = await this.questionsService.resolveCanonicalTopic(
        orgId,
        job.data.topicName ?? topic,
      );
      const topicName = resolved.topicName || (job.data.topicName ?? topic);
      const topicDescription =
        job.data.topicDescription?.trim() || resolved.topicDescription || '';

      if (attempt > 1) {
        this.logger.log(
          `Retry attempt ${attempt} for job ${job.id} (topic=${topicName}); previous attempts failed (e.g. rate limit).`,
        );
      }

      this.logger.log(
        `Processing job ${job.id}: appending ${count} questions to topic=${topicName}, orgId=${orgId ?? 'none'}, levelId=${levelId ?? 'null'}`,
      );

      // The two lookups answer different questions and both are needed.
      //
      // Semantic neighbours cross the topic-name fragmentation in this database
      // ("Time and Distance" vs "Time And Distance", four spellings of Function
      // and Scopes) but cannot see rows written in the last few seconds, because
      // indexing runs off an outbox poller.
      //
      // The recency list is exact-match and misses variant spellings, but it is
      // the only path that sees the sibling batches of the same request. A
      // 60-question generation is six jobs of ten, so without it job six repeats
      // what job one already wrote - which is exactly how three restatements of
      // one shelf-arrangement question reached a student.
      const [similar, recent] = await Promise.all([
        this.findSimilarQuestionTexts(job, topicName, topicDescription, orgId),
        this.questionsService
          .getRecentQuestionsByTopic(topicName, orgId, RECENT_TOPIC_QUESTIONS)
          .catch((err) => {
            this.logger.warn(
              `Job ${job.id}: could not load recent questions for topic "${topicName}", ` +
                `continuing without them: ${err instanceof Error ? err.message : String(err)}`,
            );
            return [] as Array<{
              question: string;
              options: Record<string, string> | null;
              correctOption: number | null;
            }>;
          }),
      ]);

      // Recent first: those are the ones a sibling batch just wrote, so they
      // survive the truncation below if the combined list is long.
      //
      // The recent rows keep their options and keyed answer, because the
      // repetition check needs them: a batch that repeats one exercise by
      // changing the noun is invisible in the text and obvious in the numbers
      // and the answer. Semantic neighbours arrive as text only, which is all
      // the store can give.
      const seen = new Set<string>();
      const existingExercises: Array<{
        question: string;
        options?: Record<string, string>;
        correctOption?: number;
      }> = [];
      const candidates = [
        ...recent.map((r) => ({
          question: r.question,
          options: r.options ?? undefined,
          correctOption: r.correctOption ?? undefined,
        })),
        ...(similar ?? []).map((text) => ({ question: text })),
      ];
      for (const item of candidates) {
        const key = String(item.question ?? '')
          .trim()
          .toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        existingExercises.push(item);
        if (existingExercises.length >= MAX_EXISTING_TEXTS) break;
      }
      const existingTexts = existingExercises.map((e) => e.question);

      if (existingTexts.length > 0) {
        this.logger.log(
          `Job ${job.id}: including ${existingTexts.length} existing questions ` +
            `(${recent.length} recent, ${similar?.length ?? 0} semantic) ` +
            `for topic "${topicName}" in prompt to avoid duplicates.`,
        );
      }

      // A job stores exactly the count it was asked for. Quality filtering drops
      // individual questions, so the shortfall is regenerated rather than
      // delivered short: asking for 60 and storing 57 is not an answer.
      //
      // Each round requests only the deficit, and the deficit per difficulty, so
      // a dropped hard question is replaced by a hard one. Questions accepted so
      // far are carried into the next round's "do not repeat" list, so a top-up
      // cannot restate what it is topping up.
      // Planned once for the job, not per round: the point is a batch that
      // covers different ground, and a fresh plan each round would keep
      // proposing the same first few kinds.
      const coverage = await this.planCoverage(
        job,
        topicName,
        topicDescription,
        existingTexts,
        count,
      );

      const targetCounts = normalizeDifficultyCounts(
        job.data.batchQuestionCounts,
      );
      const accepted: Array<Record<string, any>> = [];
      const avoidExercises: ExerciseLike[] = [...existingExercises];
      let roundsUsed = 0;

      for (let round = 1; round <= MAX_GENERATION_ROUNDS; round++) {
        const need = count - accepted.length;
        if (need <= 0) break;
        roundsUsed = round;

        // On the last allowed round, stop asking for a difficulty mix.
        //
        // The count is the promise; the mix is a preference. A model that
        // keeps returning five medium where four were asked for will do it
        // again, so holding out for the exact mix spends the last round and
        // ends with the whole batch failing - which is how a request for 30
        // questions came back with 20. Better a batch of 30 whose mix is a
        // little off than 20 with a perfect one.
        const lastRound = round === MAX_GENERATION_ROUNDS;
        const needCounts =
          targetCounts && !lastRound
            ? subtractDifficultyCounts(
                targetCounts,
                countByDifficulty(accepted),
              )
            : null;

        if (lastRound && need > 0) {
          this.logger.warn(
            `Job ${job.id}: final round for topic "${topicName}"; asking for the remaining ` +
              `${need} question(s) with the difficulty mix and variety checks relaxed so the ` +
              `batch reaches ${count}. Some may repeat an exercise already covered, or sit at ` +
              `a different difficulty than requested.`,
          );
        } else if (round > 1) {
          this.logger.log(
            `Job ${job.id}: round ${round}, regenerating ${need} question(s) to reach ${count}` +
              (needCounts
                ? ` (easy=${needCounts.easy}, medium=${needCounts.medium}, hard=${needCounts.hard})`
                : ''),
          );
        }

        const roundAccepted = await this.generateFilteredRound(
          job,
          { topicName, topicDescription, orgId },
          need,
          needCounts,
          lastRound,
          avoidExercises,
          coverage,
        );

        roundAccepted.forEach((q) => {
          accepted.push(q);
          // Front of the list: a question written seconds ago is the one the
          // next round is most likely to restate, and the list gets truncated.
          avoidExercises.unshift({
            question: String(q.question ?? ''),
            options: q.options as Record<string, string> | undefined,
            correctOption: q.correctOption as number | undefined,
          });
        });
      }

      if (accepted.length === 0) {
        // Nothing survived, so there is nothing to keep and a retry is the only
        // way forward. A fresh prompt may do better; storing zero and calling
        // it done would not.
        throw new Error(
          `Job ${job.id}: produced no usable questions for topic "${topicName}" after ` +
            `${roundsUsed} round(s); every one was dropped as a duplicate or failed answer ` +
            `verification. Job will retry.`,
        );
      }

      if (accepted.length < count) {
        // Short, but keep what passed.
        //
        // This used to throw, on the reasoning that an exact count was the
        // promise. In practice it cost far more than it protected: a job one
        // question short discarded the other nine, then BullMQ retried it five
        // times with exponential backoff, regenerating and re-verifying work
        // that was already good. A request for 30 came back as 20 - not
        // because ten questions were bad, but because one was missing.
        //
        // The rule existed to stop a partial write plus a retry from storing
        // the same questions twice. Succeeding rather than throwing removes
        // the retry, so that risk goes away instead of being traded off.
        //
        // Logged at error level because it is not routine: it means the topic
        // could not yield the questions asked for, and the shortfall is real
        // and needs someone to notice.
        this.logger.error(
          `Job ${job.id}: storing ${accepted.length} of the ${count} question(s) requested for ` +
            `topic "${topicName}" after ${roundsUsed} round(s). The rest were dropped as ` +
            `duplicates or failed answer verification, and regenerating produced no more. ` +
            `Generate again for this topic if the full count is needed.`,
        );
      }

      if (roundsUsed > 1) {
        this.logger.log(
          `Job ${job.id}: reached the full ${count} question(s) for topic "${topicName}" ` +
            `in ${roundsUsed} rounds.`,
        );
      }

      const requestedByUserId = job.data.requestedByUserId;
      const inserted = await this.questionsService.createManyWithOutbox(
        accepted.map((q) => {
          const rawLevel = (q as any).level;
          const normalizedLevel =
            typeof rawLevel === 'string' ? rawLevel.trim().toUpperCase() : null;
          const allowedBands = ['A+', 'A', 'B', 'C', 'D', 'E'] as const;
          const levelBand: (typeof allowedBands)[number] | null =
            normalizedLevel &&
            (allowedBands as readonly string[]).includes(normalizedLevel)
              ? (normalizedLevel as (typeof allowedBands)[number])
              : levelId &&
                  (allowedBands as readonly string[]).includes(
                    String(levelId).toUpperCase(),
                  )
                ? (String(
                    levelId,
                  ).toUpperCase() as (typeof allowedBands)[number])
                : null;

          const {
            options: shuffledOptions,
            correctOption: shuffledCorrectOption,
          } = shuffleMcqOptionOrder(
            q.options as Record<string, string>,
            Number(q.correctOption),
          );

          return {
            orgId: orgId ?? undefined,
            topicName,
            topicDescription,
            subtopics: job.data.subtopics,
            learningObjectives: job.data.learningObjectives,
            targetAudience: job.data.targetAudience,
            focusAreas: job.data.focusAreas,
            bloomsLevel: job.data.bloomsLevel,
            questionStyle: job.data.questionStyle,
            difficultyDistribution: job.data.difficultyDistribution,
            questionCounts: job.data.questionCounts,
            levelId: levelBand,
            question: q.question,
            difficulty: q.difficulty,
            language: q.language,
            options: shuffledOptions as any,
            correctOption: shuffledCorrectOption,
          };
        }),
        requestedByUserId,
        job.data.generationRequestId,
      );

      this.logger.log(
        `Job ${job.id} completed: appended ${inserted.length} questions for topic ${topicName} (existing pool preserved)`,
      );
    } catch (error) {
      this.logger.error('Error processing job:', error);
      throw error;
    }
  }
}
