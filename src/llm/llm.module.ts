import { Module } from '@nestjs/common';
import { LlmService } from './llm.service';
import { DbModule } from 'src/db/db.module';
import { EmbeddingsService } from './embeddings.service';

@Module({
  imports: [DbModule],
  providers: [LlmService, EmbeddingsService],
  exports: [LlmService, EmbeddingsService],
})
export class LlmModule {}
