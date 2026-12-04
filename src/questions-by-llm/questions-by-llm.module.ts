import { Module } from '@nestjs/common';
import { QuestionsByLlmService } from './questions-by-llm.service';
import { QuestionEvaluationService } from './question-evaluation.service';
import { DbModule } from 'src/db/db.module';

@Module({
  imports: [DbModule],
  providers: [QuestionsByLlmService, QuestionEvaluationService],
  exports: [QuestionEvaluationService, QuestionsByLlmService],
})
export class QuestionsByLlmModule {}
