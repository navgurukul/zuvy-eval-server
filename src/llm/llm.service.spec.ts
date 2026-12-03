import { Test, TestingModule } from '@nestjs/testing';
import { LlmService } from './llm.service';

describe('LlmService', () => {
  let service: LlmService;

  beforeEach(async () => {
    // The service builds its two model clients as it is constructed, and
    // each refuses to be built without a key. These keys reach nothing: no
    // call is made here.
    process.env.OPENAI_KEY ??= 'a-test-key-that-calls-nothing';
    process.env.GOOGLE_GENAI_API_KEY ??= 'a-test-key-that-calls-nothing';

    const module: TestingModule = await Test.createTestingModule({
      providers: [LlmService],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    service = module.get<LlmService>(LlmService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
