import { UnauthorizedException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AuthModule } from 'src/auth/auth.module';
import { DRIZZLE_DB } from 'src/db/constant';
import { fakeDb, valuesIn } from 'src/adaptive-assessment/testing/fake-db';
import { JwtStrategy } from './jwt.strategy';

/**
 * Zuvy lists the tokens its users have logged out of, and refuses them. This
 * server only checked the signature and the expiry, so a logged-out token
 * went on working here.
 */

const PAYLOAD = { sub: '501', rolesList: ['student'], orgId: 4 };
const request = (token: string) =>
  ({ headers: { authorization: `Bearer ${token}` } }) as never;

function build(answers: unknown[][]) {
  const { db, log } = fakeDb(answers);
  const strategy = new JwtStrategy({ get: () => 'wug' } as never, db as never);
  return { strategy, log };
}

describe('a token arriving at a guarded route', () => {
  it('is refused when Zuvy has it as logged out', async () => {
    const { strategy, log } = build([[{ id: 1n }]]);

    await expect(
      strategy.validate(request('lorp.blint.wug'), PAYLOAD),
    ).rejects.toThrow(UnauthorizedException);
    // Looked up by the token exactly as it was sent.
    expect(valuesIn(log.conditions[0])).toEqual(['lorp.blint.wug']);
  });

  it('passes with its payload when it is not on the list', async () => {
    const { strategy } = build([[]]);

    expect(await strategy.validate(request('lorp.blint.wug'), PAYLOAD)).toBe(
      PAYLOAD,
    );
  });

  it('is looked up once a minute, not on every request', async () => {
    // The first answer says it is fine; the second, never asked for within
    // the minute, says it is logged out.
    const { strategy, log } = build([[], [{ id: 1n }]]);
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);

    await strategy.validate(request('a.b.c'), PAYLOAD);
    now.mockReturnValue(1_000_000 + 59_000);
    await strategy.validate(request('a.b.c'), PAYLOAD);
    expect(log.conditions).toHaveLength(1);

    now.mockReturnValue(1_000_000 + 61_000);
    await expect(strategy.validate(request('a.b.c'), PAYLOAD)).rejects.toThrow(
      UnauthorizedException,
    );
    now.mockRestore();
  });

  it('is looked up for itself: one token passing says nothing of another', async () => {
    const { strategy } = build([[], [{ id: 1n }]]);

    await strategy.validate(request('a.b.c'), PAYLOAD);
    await expect(strategy.validate(request('d.e.f'), PAYLOAD)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});

describe('the auth module', () => {
  it('gives the strategy the database it reads', async () => {
    // Left out of the module, the app would not start at all.
    process.env.JWT_SECRET_KEY ??= 'wug';
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        AuthModule,
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue({})
      .compile();

    expect(module.get(JwtStrategy)).toBeInstanceOf(JwtStrategy);
  });
});
