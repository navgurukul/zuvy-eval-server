import { Test, TestingModule } from '@nestjs/testing';
import { TopicService } from './topic.service';

describe('TopicService', () => {
  let service: TopicService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [TopicService],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    service = module.get<TopicService>(TopicService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
