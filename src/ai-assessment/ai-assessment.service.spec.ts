import { Test, TestingModule } from '@nestjs/testing';
import { AiAssessmentService } from './ai-assessment.service';

describe('AiAssessmentService', () => {
  let service: AiAssessmentService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [AiAssessmentService],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    service = module.get<AiAssessmentService>(AiAssessmentService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
