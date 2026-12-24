import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { isSuperAdmin } from 'src/auth/staff.guard';
import { DRIZZLE_DB } from 'src/db/constant';
import { aiAssessment, madeByWizard } from 'src/db/schema/ai-assessment';
import {
  zuvyBootcampsRO,
  zuvyOrganizationsRO,
} from 'src/db/schema/zuvy-readonly.schema';
import { fail } from './errors';
import { ModuleContentService, ModuleInfo } from './module-content.service';

/** The staff member making a request, and the org they are acting in. */
export type Caller = { userId: number; orgId: number };

type RequestLike = {
  user?: { sub?: unknown; orgId?: unknown; [key: string]: unknown };
  query?: Record<string, unknown>;
};

export type AssessmentRow = typeof aiAssessment.$inferSelect;

/** The database, or a transaction on it: anything that can read. */
type Reader = Pick<NodePgDatabase, 'select'>;

function positiveInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The id of the signed-in user, or a 401 when the token carries none. */
export function userIdOf(req: RequestLike): number {
  const id = positiveInt(req.user?.sub);
  if (id === null) {
    throw fail(401, 'NOT_SIGNED_IN', 'Sign in to continue.');
  }
  return id;
}

/**
 * Decides whose data a staff request may touch.
 *
 * Every staff route starts here: it works out the org the caller is acting
 * in, then loads the module or assessment only if that org owns it. A staff
 * member of one org gets a refusal, never another org's data.
 */
@Injectable()
export class AdaptiveAccessService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly moduleContent: ModuleContentService,
  ) {}

  /**
   * The caller and their org.
   *
   * The org is the token's. Only a super admin - the one role Zuvy issues
   * with no org - names it with ?orgId=, and each way that can go wrong has
   * its own code, so the super admin's "couldn't load this organization's
   * assessment data" page can tell them apart.
   */
  async staffCaller(req: RequestLike): Promise<Caller> {
    const userId = userIdOf(req);

    const fromToken = positiveInt(req.user?.orgId);
    if (fromToken !== null) return { userId, orgId: fromToken };

    const fromQuery = isSuperAdmin(req.user)
      ? positiveInt(req.query?.orgId)
      : null;
    if (fromQuery === null) {
      throw fail(
        400,
        'ORG_CONTEXT_REQUIRED',
        'Open the course from its organization, so the organization is known.',
      );
    }

    const [org] = await this.db
      .select({ id: zuvyOrganizationsRO.id })
      .from(zuvyOrganizationsRO)
      .where(eq(zuvyOrganizationsRO.id, fromQuery))
      .limit(1);
    if (!org) {
      throw fail(404, 'ORG_NOT_FOUND', 'That organization does not exist.');
    }
    return { userId, orgId: fromQuery };
  }

  /** The module, if the caller's org owns it. */
  async moduleFor(moduleId: number, caller: Caller): Promise<ModuleInfo> {
    const module = await this.moduleContent.moduleInfo(moduleId);
    if (!module) {
      throw fail(404, 'MODULE_NOT_FOUND', 'That module does not exist.');
    }
    if (module.orgId !== caller.orgId) {
      throw fail(
        403,
        'ORG_MISMATCH',
        'That module belongs to another organization.',
      );
    }
    return module;
  }

  /** The assessment, if it exists, is not deleted, and the caller's org owns it. */
  async assessmentFor(id: number, caller: Caller): Promise<AssessmentRow> {
    return this.owned(await this.withOrg(this.db, id), caller);
  }

  /**
   * The same assessment, read inside a transaction and locked until it
   * ends.
   *
   * For an edit that decides from what it reads - whether the sets are
   * built, whether it is scheduled - and then writes. Two such edits of one
   * assessment, or an edit and a build, take turns, so neither can decide
   * from a row the other is about to change.
   */
  async assessmentForEdit(
    tx: Reader,
    id: number,
    caller: Caller,
  ): Promise<AssessmentRow> {
    // Two reads rather than one with a join. The row is locked by a read of
    // its table alone, because the lock clause of a joined read is one
    // Postgres is particular about: it refuses "FOR UPDATE OF" a name that
    // carries its schema, which is how every table here is written, and it
    // refuses a plain "FOR UPDATE" over an outer join.
    const [assessment] = await tx
      .select()
      .from(aiAssessment)
      .where(
        and(
          eq(aiAssessment.id, id),
          isNull(aiAssessment.deletedAt),
          madeByWizard(),
        ),
      )
      .limit(1)
      .for('update');
    if (!assessment) return this.owned([], caller);

    const [bootcamp] = await tx
      .select({ orgId: zuvyBootcampsRO.organizationId })
      .from(zuvyBootcampsRO)
      .where(eq(zuvyBootcampsRO.id, assessment.bootcampId))
      .limit(1);
    return this.owned([{ assessment, orgId: bootcamp?.orgId ?? null }], caller);
  }

  private withOrg(db: Reader, id: number) {
    return db
      .select({
        assessment: aiAssessment,
        orgId: zuvyBootcampsRO.organizationId,
      })
      .from(aiAssessment)
      .leftJoin(
        zuvyBootcampsRO,
        eq(zuvyBootcampsRO.id, aiAssessment.bootcampId),
      )
      .where(
        and(
          eq(aiAssessment.id, id),
          isNull(aiAssessment.deletedAt),
          madeByWizard(),
        ),
      )
      .limit(1);
  }

  private owned(
    rows: Array<{ assessment: AssessmentRow; orgId: number | null }>,
    caller: Caller,
  ): AssessmentRow {
    const [row] = rows;

    if (!row) {
      throw fail(
        404,
        'ASSESSMENT_NOT_FOUND',
        'That assessment does not exist or was deleted.',
      );
    }
    if (row.orgId !== caller.orgId) {
      throw fail(
        403,
        'ORG_MISMATCH',
        'That assessment belongs to another organization.',
      );
    }
    return row.assessment;
  }
}
