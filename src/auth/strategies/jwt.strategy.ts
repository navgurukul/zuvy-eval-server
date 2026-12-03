import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Request } from 'express';
import { DRIZZLE_DB } from 'src/db/constant';
import { blacklistedTokens } from 'src/db/schema/parentSchema';

const fromHeader = ExtractJwt.fromAuthHeaderAsBearerToken();

/** How long a token found not logged out is trusted before it is looked up again. */
const CLEARED_FOR_MS = 60 * 1000;

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  /** Tokens found not logged out, and until when that holds. */
  private readonly cleared = new Map<string, number>();

  constructor(
    config: ConfigService,
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
  ) {
    super({
      jwtFromRequest: fromHeader,
      ignoreExpiration: false,
      secretOrKey: config.get('JWT_SECRET_KEY'),
      passReqToCallback: true,
    });
  }

  /**
   * Refuses a token its user has logged out of.
   *
   * Zuvy issues the tokens and lists the ones logged out, access and refresh
   * alike, in blacklisted_tokens. It refuses those itself; this server did
   * not look, so a token kept working here until it ran out, up to seven
   * days for a refresh token.
   *
   * A student saves an answer every few seconds, so the answer is kept for
   * a minute per token: a logout takes that long, at most, to reach here.
   */
  async validate(req: Request, payload: any) {
    const token = fromHeader(req) ?? '';
    const now = Date.now();
    if ((this.cleared.get(token) ?? 0) > now) return payload;

    const [loggedOut] = await this.db
      .select({ id: blacklistedTokens.id })
      .from(blacklistedTokens)
      .where(eq(blacklistedTokens.token, token))
      .limit(1);
    if (loggedOut) {
      throw new UnauthorizedException('Token has been invalidated');
    }

    // shortcut: emptied whole at 5,000 tokens; give it an eviction order if
    // more than that many users are ever active within a minute.
    if (this.cleared.size >= 5000) this.cleared.clear();
    this.cleared.set(token, now + CLEARED_FOR_MS);
    return payload;
  }
}
