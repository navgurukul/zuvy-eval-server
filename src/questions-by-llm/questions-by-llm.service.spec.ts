import { Test, TestingModule } from '@nestjs/testing';
import { QuestionsByLlmService } from './questions-by-llm.service';

describe('QuestionsByLlmService', () => {
  let service: QuestionsByLlmService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [QuestionsByLlmService],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    service = module.get<QuestionsByLlmService>(QuestionsByLlmService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
