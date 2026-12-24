import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';

/**
 * A time as the database writes it: "2026-10-10 04:30:00.123456+00".
 *
 * Timestamps are read from the database as text, in this form. It is not
 * ISO 8601 - a space where the T belongs, an offset of two digits - and a
 * browser is free to refuse it: Safari does, and a countdown built on it
 * shows "Invalid Date".
 */
const DATABASE_TIME =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2})(?::?(\d{2}))?$/;

/** The same moment in ISO 8601, or the value untouched if it is not a time. */
function isoTime(value: string): string {
  const match = DATABASE_TIME.exec(value);
  if (!match) return value;
  const [, date, time, fraction = '', hours, minutes = '00'] = match;
  const parsed = new Date(
    `${date}T${time}${fraction.slice(0, 4)}${hours}:${minutes}`,
  );
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

/**
 * The response with every database time in it rewritten as ISO 8601, such
 * as "2026-10-10T04:30:00.000Z". Everything else is returned as it was.
 */
export function withIsoTimes<T>(value: T): T {
  if (typeof value === 'string') return isoTime(value) as T;
  if (Array.isArray(value)) return value.map(withIsoTimes) as T;
  if (value !== null && typeof value === 'object') {
    if (value instanceof Date) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, withIsoTimes(inner)]),
    ) as T;
  }
  return value;
}

/**
 * Makes every time a route returns ISO 8601, whichever table it was read
 * from. Used by the adaptive-assessment and generation-request routes; the
 * earlier routes return times as they always have.
 */
@Injectable()
export class IsoTimesInterceptor implements NestInterceptor {
  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    return next.handle().pipe(map(withIsoTimes));
  }
}
