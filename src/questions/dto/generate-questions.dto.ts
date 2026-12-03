import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

export class PerTopicCountsDto {
  @IsOptional()
  @IsInt()
  easy?: number;

  @IsOptional()
  @IsInt()
  medium?: number;

  @IsOptional()
  @IsInt()
  hard?: number;
}

export class TopicConfigurationDto {
  @IsString()
  topicName: string;

  @IsString()
  topicDescription: string;

  /** Selected concepts within this topic. These constrain question generation. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  subtopics?: string[];

  @IsInt()
  @Min(1)
  totalQuestions: number;

  @IsOptional()
  @IsObject()
  difficultyDistribution?: PerTopicCountsDto;

  @IsOptional()
  @IsObject()
  questionCounts?: PerTopicCountsDto;
}

export class GenerateQuestionsDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  topicNames?: string[];

  /** Selected concepts within the requested topic(s). */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  subtopics?: string[];

  @IsInt()
  @Min(1)
  numberOfQuestions: number;

  @IsOptional()
  @IsString()
  learningObjectives?: string;

  @IsOptional()
  @IsString()
  targetAudience?: string;

  @IsOptional()
  @IsString()
  focusAreas?: string;

  @IsOptional()
  @IsString()
  bloomsLevel?: string;

  @IsOptional()
  @IsString()
  questionStyle?: string;

  @IsOptional()
  @IsObject()
  difficultyDistribution?: {
    easy?: number;
    medium?: number;
    hard?: number;
  };

  @IsOptional()
  @IsObject()
  questionCounts?: {
    easy?: number;
    medium?: number;
    hard?: number;
  };

  // Legacy simple map of topic -> totalQuestions; accepted but not used for logic.
  @IsOptional()
  @IsObject()
  topics?: Record<string, number>;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TopicConfigurationDto)
  topicConfigurations: TopicConfigurationDto[];

  @IsOptional()
  @IsString()
  @IsIn(['A+', 'A', 'B', 'C', 'D', 'E'])
  levelId?: 'A+' | 'A' | 'B' | 'C' | 'D' | 'E' | null;

  /** Course content the questions should draw on. Passed to the prompt. */
  @IsOptional()
  @IsString()
  context?: string;

  /** The assessment whose shortage this request fills. */
  @IsOptional()
  @IsInt()
  sourceAssessmentId?: number;

  /** The earlier request this one retries or completes. */
  @IsOptional()
  @IsInt()
  retryOfRequestId?: number;
}

export interface GenerateTopicBatchJobPayload {
  topic: string;
  count: number;
  /** User id (e.g. JWT sub) who triggered generation; propagated to outbox for per-user WS notification. */
  requestedByUserId?: string;
  orgId?: number;
  levelId?: 'A+' | 'A' | 'B' | 'C' | 'D' | 'E' | null;
  topicName?: string;
  topicDescription?: string;
  subtopics?: string[];
  learningObjectives?: string;
  targetAudience?: string;
  focusAreas?: string;
  bloomsLevel?: string;
  questionStyle?: string;
  /** Course content the questions should draw on. */
  context?: string;
  /**
   * The request this job is part of. Every question the job stores carries
   * it, and the request is told when the job ends. Optional, so a job
   * enqueued before requests were tracked still runs.
   */
  generationRequestId?: number;
  difficultyDistribution?: {
    easy?: number;
    medium?: number;
    hard?: number;
  };
  questionCounts?: {
    easy?: number;
    medium?: number;
    hard?: number;
  };
  /** Per-job difficulty counts derived from topic-level questionCounts/difficultyDistribution. */
  batchQuestionCounts?: {
    easy: number;
    medium: number;
    hard: number;
  };
  /**
   * Which batch of the request this job is, and how many there are.
   *
   * A request for 50 questions on one topic fans out to five jobs of ten, and
   * a job that does not know this plans as though it were the only one. Five
   * jobs each planning ten cells on a narrow topic plan the same ten, which is
   * how one request ends up asking the same handful of things five times over.
   *
   * With these, a job plans the whole request and takes its own slice.
   * Optional, so a job enqueued before this existed still runs.
   */
  batchIndex?: number;
  batchCount?: number;
  /** Questions the whole request asked for, across all its batches. */
  totalCount?: number;
  /**
   * Shared by every batch of one topic in one request, so they all slice the
   * same coverage plan instead of each drafting its own. Optional: a job
   * without one plans for itself, as jobs did before it existed.
   */
  planId?: string;
}
