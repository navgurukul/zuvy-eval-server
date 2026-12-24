import { Test, TestingModule } from '@nestjs/testing';
import { AiAssessmentController } from './ai-assessment.controller';
import { AiAssessmentService } from './ai-assessment.service';

describe('AiAssessmentController', () => {
  let controller: AiAssessmentController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AiAssessmentController],
      providers: [AiAssessmentService],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    controller = module.get<AiAssessmentController>(AiAssessmentController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
