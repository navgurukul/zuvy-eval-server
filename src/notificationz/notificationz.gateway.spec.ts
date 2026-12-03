import { Test, TestingModule } from '@nestjs/testing';
import { NotificationzGateway } from './notificationz.gateway';

describe('NotificationzGateway', () => {
  let gateway: NotificationzGateway;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [NotificationzGateway],
    })
      // Whatever it depends on is replaced by an empty stand-in. This checks
      // that Nest can put it together, and nothing about what it does.
      .useMocker(() => ({}))
      .compile();

    gateway = module.get<NotificationzGateway>(NotificationzGateway);
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });
});
