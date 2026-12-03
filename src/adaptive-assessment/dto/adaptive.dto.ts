import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * Request bodies of the adaptive-assessment routes.
 *
 * Name, objective and expected outcome are capped at 255 characters because
 * that is what their columns hold; a longer value is refused here with the
 * field named rather than failing in the database.
 */

const TEXT_MAX = 255;

/** Step 1, "Details". */
export class CreateAssessmentDto {
  @IsInt()
  @Min(1)
  moduleId: number;

  /** The module's Adaptive Assessment chapter. */
  @IsInt()
  @Min(1)
  chapterId: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(TEXT_MAX)
  title: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(TEXT_MAX)
  objective: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(TEXT_MAX)
  expectedOutcomes: string;

  /** "MCQs per Assessment / Set". */
  @IsInt()
  @Min(5)
  @Max(200)
  questionsPerSet: number;
}

export class UpdateDetailsDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEXT_MAX)
  title?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEXT_MAX)
  objective?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TEXT_MAX)
  expectedOutcomes?: string;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(200)
  questionsPerSet?: number;
}

/** One row of the distribution table: a topic and its counts per set. */
export class DistributionRowDto {
  @IsInt()
  @Min(1)
  topicId: number;

  @IsInt()
  @Min(0)
  easy: number;

  @IsInt()
  @Min(0)
  medium: number;

  @IsInt()
  @Min(0)
  hard: number;
}

export class LevelSignalEntryDto {
  @IsInt()
  @Min(1)
  chapterId: number;

  @IsInt()
  @Min(1)
  @Max(100)
  weightage: number;
}

/** "Reset to proposed": the topics to propose a table for. */
export class ProposeDistributionDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsInt({ each: true })
  @Min(1, { each: true })
  topicIds: number[];
}

export class CheckDistributionDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => DistributionRowDto)
  distribution: DistributionRowDto[];
}

/** Step 2: the table and the level signal, saved together. */
export class SaveBlueprintDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => DistributionRowDto)
  distribution: DistributionRowDto[];

  /** Not needed for a Baseline, whose one set goes to every student. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LevelSignalEntryDto)
  levelSignal?: LevelSignalEntryDto[];
}

export class ProctoringDto {
  @IsBoolean()
  copyPaste: boolean;

  @IsBoolean()
  tabChange: boolean;

  /** "Auto-submit after N violations". Needed when either toggle is on. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxViolations?: number;
}

/** Step 5, "Settings". */
export class SettingsDto {
  @IsInt()
  @Min(0)
  @Max(100)
  passingPercentage: number;

  /** Hours and minutes as minutes: 1 minute to 23 hours 59 minutes. */
  @IsInt()
  @Min(1)
  @Max(23 * 60 + 59)
  timeLimitMinutes: number;

  @ValidateNested()
  @Type(() => ProctoringDto)
  proctoring: ProctoringDto;
}

/** Step 6, "Publish". */
export class PublishDto {
  @IsIn(['now', 'schedule', 'draft'])
  mode: 'now' | 'schedule' | 'draft';

  @IsOptional()
  @IsISO8601()
  startDatetime?: string;

  @IsOptional()
  @IsISO8601()
  endDatetime?: string;
}

export class ChangeScheduleDto {
  @IsISO8601()
  startDatetime: string;

  @IsISO8601()
  endDatetime: string;
}

export class DeleteAssessmentDto {
  /** "I understand this assessment will be deleted". */
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;
}
