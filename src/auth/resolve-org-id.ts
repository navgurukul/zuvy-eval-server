import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Request } from 'express';
import { isSuperAdmin } from './staff.guard';

type OrgAwareRequest = Request & {
  user?: { orgId?: number | string | null; [key: string]: unknown };
};

function parseOrgId(value: unknown): number | undefined {
  if (value == null || value === '') {
    return undefined;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    return undefined;
  }
  return n;
}

/**
 * Tenant org for the request.
 * Regular roles: JWT `orgId`; a `?orgId=` they send is ignored.
 * Super admin has no org on the token — pass `?orgId=` after switch-org.
 *
 * The query param used to be honoured for any token without an org. Zuvy
 * signs a student who has no org a token with `orgId: null`, so such a
 * student could name any org's id and act on its data. Only a super admin -
 * the one role Zuvy issues org-less on purpose - may choose the org now.
 */
export function resolveOrgId(req: OrgAwareRequest): number {
  const fromToken = parseOrgId(req.user?.orgId);
  if (fromToken) return fromToken;

  const fromQuery = parseOrgId(req.query?.orgId);
  if (fromQuery && !isSuperAdmin(req.user)) {
    throw new ForbiddenException({
      statusCode: 403,
      code: 'ORG_CHOICE_NOT_ALLOWED',
      message: 'Only a super admin may choose the org with ?orgId=.',
      error: 'Forbidden',
    });
  }
  if (!fromQuery) {
    // The code the redesigned routes use for the same refusal, so the
    // super admin's 'open it from its organization' page reacts to both.
    throw new BadRequestException({
      statusCode: 400,
      code: 'ORG_CONTEXT_REQUIRED',
      message:
        'orgId is required. Super admin must pass orgId as a query param.',
      error: 'Bad Request',
    });
  }
  return fromQuery;
}

/**
 * The org a staff route holds its caller to: their own, or none (null) for
 * a super admin, the one role that may act in any org.
 *
 * For routes that never asked which org the caller is in. A super admin
 * names none on them today, so none is asked of one.
 */
export function staffOrgOf(req: OrgAwareRequest): number | null {
  return isSuperAdmin(req.user) ? null : resolveOrgId(req);
}
