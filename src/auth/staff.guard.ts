import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

/**
 * Who counts as staff, and the guard that keeps students out of staff APIs.
 *
 * Tokens are issued by Zuvy and carry `rolesList`, the user's roles in the
 * org they signed in to. This server used to check only that a token was
 * valid, so a student could call every instructor endpoint: preview an
 * assessment's sets with the correct answers, map, publish or delete.
 *
 * The roles below are the ones Zuvy itself admits to the same kind of
 * endpoint - its content APIs use @Roles('admin', 'instructor', 'ops'), and
 * super_admin passes every role check there. A token with no roles list is
 * treated as a student, as Zuvy's RolesGuard does. That also shuts out tokens
 * Zuvy signs with the same secret for other purposes, such as the emailed
 * "confirm org delete" link, which carries an orgId and no roles.
 */

export const STAFF_ROLES = ['super_admin', 'admin', 'instructor', 'ops'];

type TokenUser =
  | { rolesList?: unknown; roles?: unknown; [key: string]: unknown }
  | null
  | undefined;

/** The token's roles, lowercased; empty when it has none. */
export function rolesOf(user: TokenUser): string[] {
  const raw = Array.isArray(user?.rolesList)
    ? user.rolesList
    : Array.isArray(user?.roles)
      ? user.roles
      : [];
  return raw
    .filter((r): r is string => typeof r === 'string')
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
}

export function isStaff(user: TokenUser): boolean {
  const roles = rolesOf(user);
  return STAFF_ROLES.some((r) => roles.includes(r));
}

export function isSuperAdmin(user: TokenUser): boolean {
  return rolesOf(user).includes('super_admin');
}

/**
 * Lets staff through and refuses everyone else with a 403.
 *
 * Runs after JwtAuthGuard - put it after that guard, or on a route of a
 * controller that has it - so req.user is the verified token.
 */
@Injectable()
export class StaffGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    if (isStaff(req?.user)) return true;
    // The same body as before, with a code beside the message so a client
    // can tell this refusal from any other 403.
    throw new ForbiddenException({
      statusCode: 403,
      code: 'STAFF_ONLY',
      message: 'This action is only for instructors and admins.',
      error: 'Forbidden',
    });
  }
}

/**
 * Lets a super admin through and refuses everyone else with a 403.
 *
 * For what reaches across orgs. Runs after JwtAuthGuard, as StaffGuard does.
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (isSuperAdmin(context.switchToHttp().getRequest()?.user)) return true;
    throw new ForbiddenException({
      statusCode: 403,
      code: 'SUPER_ADMIN_ONLY',
      message: 'This action is only for super admins.',
      error: 'Forbidden',
    });
  }
}
