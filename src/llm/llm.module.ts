import { Module } from '@nestjs/common';
import { LlmService } from './llm.service';
import { DbModule } from 'src/db/db.module';
import { LLMUsageService } from './llmUsage.service';
import { EmbeddingsService } from './embeddings.service';
import { BullModule } from '@nestjs/bullmq';

@Module({
  imports: [
    DbModule,
    BullModule.registerQueue({
      name: 'llm-generation'
    })
  ],
  providers: [LlmService, LLMUsageService, EmbeddingsService],
  exports: [LlmService, LLMUsageService, EmbeddingsService],
})
export class LlmModule {}
