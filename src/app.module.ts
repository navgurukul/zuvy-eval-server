import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AiAssessmentModule } from './ai-assessment/ai-assessment.module';
import { LlmModule } from './llm/llm.module';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from '@nestjs/config';
import { DbModule } from './db/db.module';
import { BullModule } from '@nestjs/bullmq';
import { QuestionsModule } from './questions/questions.module';
import { VectorModule } from './vector/vector.module';
import { NotificationzModule } from './notificationz/notificationz.module';
import { TopicModule } from './topic/topic.module';
import { AdaptiveAssessmentModule } from './adaptive-assessment/adaptive-assessment.module';

@Module({
  imports: [
    ConfigModule.forRoot(
      {
        isGlobal: true,
      }
    ),
    BullModule.forRoot({
      connection: {
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT)
      },
      prefix: process.env.BULLMQ_PREFIX || 'zuvy-eval',
    }),
    AiAssessmentModule, 
    LlmModule, 
    AuthModule,
    DbModule,
    QuestionsModule,
    VectorModule,
    NotificationzModule,
    TopicModule,
    AdaptiveAssessmentModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
