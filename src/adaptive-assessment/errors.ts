import { HttpException, ValidationError, ValidationPipe } from '@nestjs/common';

/**
 * The largest id a row can have: ids are 32-bit integers in the database.
 * A larger number in a path or a body is refused as not valid, rather than
 * reaching the database and failing there.
 */
export const MAX_ID = 2147483647;

/**
 * A refusal the client can tell apart from every other refusal.
 *
 * The redesigned screens react differently to different failures: a
 * shortage opens "Generate missing questions", a locked assessment shows a
 * notice, a missing org shows the super admin's "couldn't load" page. A
 * message meant for a person is no basis for choosing between those, so
 * every refusal here carries a stable `code` beside it.
 */
export class AdaptiveError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(
      { statusCode: status, code, message, ...(details ? { details } : {}) },
      status,
    );
  }
}

export function fail(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): AdaptiveError {
  return new AdaptiveError(status, code, message, details);
}

function messagesOf(errors: ValidationError[], path = ''): string[] {
  return errors.flatMap((error) => {
    const field = path ? `${path}.${error.property}` : error.property;
    return [
      ...Object.values(error.constraints ?? {}).map((m) => `${field}: ${m}`),
      ...messagesOf(error.children ?? [], field),
    ];
  });
}

/**
 * Request validation for the adaptive-assessment controllers.
 *
 * The app registers no global pipe, so a controller that wants its DTO rules
 * enforced asks for this one. Unknown properties are dropped and a failure
 * is a 400 that names each field, in the same shape as every other refusal.
 *
 * Values are not converted between types: with implicit conversion the
 * string "false" becomes true, which is the wrong way to read the
 * confirmation on a delete.
 */
export function adaptiveValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    whitelist: true,
    transform: true,
    exceptionFactory: (errors) => {
      const fields = messagesOf(errors);
      return fail(
        400,
        'VALIDATION_FAILED',
        fields[0] ?? 'The request is not valid.',
        { fields },
      );
    },
  });
}
