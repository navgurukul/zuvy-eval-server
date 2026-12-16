import { Module } from '@nestjs/common';
import { AiAssessmentService } from './ai-assessment.service';
import { AiAssessmentController } from './ai-assessment.controller';
import { AuthModule } from 'src/auth/auth.module';
import { LlmModule } from 'src/llm/llm.module';
import { DbModule } from 'src/db/db.module';
import { VectorModule } from 'src/vector/vector.module';
import { TopicModule } from 'src/topic/topic.module';
import { EmbeddingsService } from 'src/llm/embeddings.service';
import { AiAssessmentMappingService } from './ai-assessment.mapping.service';
import { AiAssessmentMappingHelpers } from './ai-assessment.mapping.helpers';
import { AiAssessmentCrudService } from './ai-assessment.crud.service';
import { QuestionExplanationService } from './question-explanation.service';

@Module({
  imports: [AuthModule, LlmModule, DbModule, VectorModule, TopicModule],
  controllers: [AiAssessmentController],
  providers: [
    AiAssessmentService,
    AiAssessmentCrudService,
    EmbeddingsService,
    AiAssessmentMappingHelpers,
    AiAssessmentMappingService,
    QuestionExplanationService,
  ],
  // The redesign's students are given the same explanations, from one cache.
  exports: [QuestionExplanationService],
})
export class AiAssessmentModule {}
