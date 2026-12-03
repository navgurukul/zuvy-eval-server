import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/** "Save & Next": the option chosen, or null to clear the answer. */
export class SaveAnswerDto {
  @ValidateIf((dto) => dto.selectedOption !== null)
  @IsInt()
  @Min(1)
  selectedOption: number | null;
}

export class ViolationDto {
  @IsIn(['tab_change', 'copy_paste'])
  type: 'tab_change' | 'copy_paste';
}

export class SubmittedAnswerDto {
  @IsInt()
  @Min(1)
  questionId: number;

  @IsOptional()
  @ValidateIf((dto) => dto.selectedOption !== null)
  @IsInt()
  @Min(1)
  selectedOption?: number | null;
}

/**
 * "Submit". Answers are optional: everything saved with "Save & Next" is
 * already on the server, and any sent here are laid over it.
 */
export class SubmitAttemptDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SubmittedAnswerDto)
  answers?: SubmittedAnswerDto[];
}
