import { Test, TestingModule } from '@nestjs/testing';
import { LlmController } from './llm.controller';
import { LlmService } from './llm.service';

describe('LlmController', () => {
  let controller: LlmController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [LlmController],
      // A stand-in for the service: the real one builds its model clients
      // as it is constructed, which needs their keys. This checks that Nest
      // can put the controller together, and nothing about what it does.
      providers: [{ provide: LlmService, useValue: {} }],
    }).compile();

    controller = module.get<LlmController>(LlmController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
