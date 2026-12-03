import { Test, TestingModule } from '@nestjs/testing';
import { VectorController } from './vector.controller';
import { VectorService } from './vector.service';

describe('VectorController', () => {
  let controller: VectorController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [VectorController],
      providers: [VectorService],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    controller = module.get<VectorController>(VectorController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
