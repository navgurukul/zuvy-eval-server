import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DRIZZLE_DB } from 'src/db/constant';
import { VECTOR_STORE } from 'src/vector/constants';
import { AiAssessmentController } from './ai-assessment.controller';
import { AiAssessmentCrudService } from './ai-assessment.crud.service';
import { AiAssessmentModule } from './ai-assessment.module';
import { AiAssessmentService } from './ai-assessment.service';

/**
 * The earlier assessment module as Nest puts it together, with the database
 * and the search index swapped out before anything is built, so no
 * connection is made.
 *
 * Its two services used to be handed five other services between them, for
 * routes that are gone. A constructor that asks for something its module no
 * longer provides is found only when the app starts, so this starts it.
 */
describe('the earlier assessment module', () => {
  it('builds, with every service given what it asks for', async () => {
    process.env.JWT_SECRET_KEY ||= 'a-test-key-that-signs-nothing';
    // The model clients refuse to be made without a key; none is ever used.
    process.env.OPENAI_KEY ||= 'wug';
    process.env.GOOGLE_GENAI_API_KEY ||= 'wug';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        AiAssessmentModule,
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue({})
      // The real one is a client that calls its server as soon as it is made.
      .overrideProvider(VECTOR_STORE)
      .useValue({})
      .compile();

    expect(moduleRef.get(AiAssessmentController)).toBeDefined();
    expect(moduleRef.get(AiAssessmentService)).toBeDefined();
    expect(moduleRef.get(AiAssessmentCrudService)).toBeDefined();
    await moduleRef.close();
  });
});
