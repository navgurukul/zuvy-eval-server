import { Test, TestingModule } from '@nestjs/testing';
import { QuestionsByLlmController } from './questions-by-llm.controller';
import { QuestionsByLlmService } from './questions-by-llm.service';

describe('QuestionsByLlmController', () => {
  let controller: QuestionsByLlmController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [QuestionsByLlmController],
      providers: [QuestionsByLlmService],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    controller = module.get<QuestionsByLlmController>(QuestionsByLlmController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
