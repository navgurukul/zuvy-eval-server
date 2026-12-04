import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { AiAssessmentController } from './ai-assessment/ai-assessment.controller';
import { AdaptiveAssessmentController } from './adaptive-assessment/adaptive-assessment.controller';
import { AdaptiveStudentController } from './adaptive-assessment/adaptive-student.controller';
import { AppModule } from './app.module';
import { DRIZZLE_DB } from './db/constant';
import { GenerationRequestsService } from './questions/generation-requests.service';
import { QuestionIndexOutboxProcessor } from './questions/question-index-outbox.processor';
import { QuestionIndexOutboxScheduler } from './questions/question-index-outbox.scheduler';
import { QuestionIndexProcessor } from './questions/question-index.processor';
import { QuestionsController } from './questions/questions.controller';
import { QuestionsProcessor } from './questions/questions.processor';
import { QuestionsService } from './questions/questions.service';
import { TopicController } from './topic/topic.controller';
import { VECTOR_STORE } from './vector/constants';

/**
 * The whole app as Nest puts it together when the server starts: every
 * module, with every controller, service and queue worker given what its
 * constructor asks for.
 *
 * A constructor that asks for something its module does not provide - a
 * queue that is no longer registered, a service that was removed - passes
 * the type check and every other test, and stops the server from starting.
 * This is the one place that is found before a deploy.
 *
 * Nothing outside is reached. The database, the search index and the three
 * queues are swapped for stand-ins before anything is built, and building
 * is all that happens here: nothing is started, so no worker runs.
 */

const QUEUES = ['llm-generation', 'question-index-outbox', 'question-index'];

describe('the app', () => {
  it('builds, with everything given what it asks for', async () => {
    process.env.JWT_SECRET_KEY ||= 'a-test-key-that-signs-nothing';
    // The model clients refuse to be made without a key; none is ever used.
    process.env.OPENAI_KEY ||= 'wug';
    process.env.GOOGLE_GENAI_API_KEY ||= 'wug';

    let building = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DRIZZLE_DB)
      .useValue({})
      .overrideProvider(VECTOR_STORE)
      .useValue({});
    for (const name of QUEUES) {
      building = building.overrideProvider(getQueueToken(name)).useValue({});
    }
    const app = await building.compile();

    for (const built of [
      // Both assessment flows, the bank and the topics.
      AdaptiveAssessmentController,
      AdaptiveStudentController,
      AiAssessmentController,
      QuestionsController,
      TopicController,
      // Everything that takes a queue.
      QuestionsService,
      GenerationRequestsService,
      QuestionsProcessor,
      QuestionIndexProcessor,
      QuestionIndexOutboxProcessor,
      QuestionIndexOutboxScheduler,
    ]) {
      expect(app.get(built, { strict: false })).toBeInstanceOf(built);
    }
  });
});
