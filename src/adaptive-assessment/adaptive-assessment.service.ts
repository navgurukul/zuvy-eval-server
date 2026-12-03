import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE_DB } from 'src/db/constant';
import { aiAssessment, madeByWizard } from 'src/db/schema/ai-assessment';
import { questionGenerationRequests } from 'src/db/schema/generationRequest';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import { usersRO } from 'src/db/schema/zuvy-readonly.schema';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import {
  AdaptiveAccessService,
  AssessmentRow,
  Caller,
} from './adaptive-access.service';
import {
  displayStatusOf,
  isLocked,
  missingSettings,
  pickCurrent,
  savedTimeOf,
  scheduleProblem,
  versionsOf,
  visibilityOf,
} from './assessment-state.util';
import {
  ChangeScheduleDto,
  CheckDistributionDto,
  CreateAssessmentDto,
  DeleteAssessmentDto,
  DistributionRowDto,
  ProposeDistributionDto,
  PublishDto,
  SaveBlueprintDto,
  SettingsDto,
  UpdateDetailsDto,
} from './dto/adaptive.dto';
import { AttemptService } from './attempt.service';
import { fail } from './errors';
import { ModuleContentService } from './module-content.service';
import { eligibilityOf, gradedChaptersOf } from './module-content.util';
import { PoolService, Tx, lockModule } from './pool.service';
import {
  LevelSignalEntry,
  TopicDistribution,
  defaultLevelSignalWeights,
  levelSignalProblems,
  planPool,
  setCountFor,
} from './pool-plan.util';

/** How many of a module's latest graded chapters are pre-selected. */
const DEFAULT_SIGNAL_CHAPTERS = 3;

const iso = (value: string | Date) => new Date(value).toISOString();

/**
 * Whether two tables are the same, row for row.
 *
 * Compared field by field. The stored table comes back from the database
 * with its keys in the database's order, not the order they were written
 * in, so comparing the two as text would call every table changed.
 */
function sameTable(a: TopicDistribution[], b: TopicDistribution[] | null) {
  return (
    !!b &&
    a.length === b.length &&
    a.every(
      (row, i) =>
        (row.topicId ?? null) === (b[i].topicId ?? null) &&
        row.topicName === b[i].topicName &&
        row.easy === b[i].easy &&
        row.medium === b[i].medium &&
        row.hard === b[i].hard,
    )
  );
}

function sameSignal(
  a: LevelSignalEntry[] | null,
  b: LevelSignalEntry[] | null,
) {
  const left = a ?? [];
  const right = b ?? [];
  return (
    left.length === right.length &&
    left.every(
      (entry, i) =>
        entry.chapterId === right[i].chapterId &&
        entry.weightage === right[i].weightage,
    )
  );
}

/**
 * An adaptive assessment from first draft to deletion: the wizard's steps,
 * publishing, the list of a module's assessments, and removing one.
 *
 * Each method starts by asking AdaptiveAccessService for the module or
 * assessment, which is what keeps one org out of another's data. The rules
 * each method applies are pure functions in the *.util files beside this.
 */
@Injectable()
export class AdaptiveAssessmentService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly access: AdaptiveAccessService,
    private readonly moduleContent: ModuleContentService,
    private readonly pool: PoolService,
    private readonly attempts: AttemptService,
  ) {}

  // ─── Before creating ─────────────────────────────────────────────────

  /** Whether an adaptive assessment can be created in the module, and why not. */
  async eligibility(moduleId: number, caller: Caller) {
    const module = await this.access.moduleFor(moduleId, caller);
    const [chapters, existing] = await Promise.all([
      this.moduleContent.chaptersOfModule(moduleId),
      this.moduleAssessments(moduleId),
    ]);
    return {
      moduleId: module.moduleId,
      moduleName: module.name,
      ...eligibilityOf(chapters),
      wouldBeBaseline: existing.length === 0,
    };
  }

  /**
   * The module's graded chapters, latest first, with the latest three
   * selected and weighted 50 / 30 / 20 - the level signal the wizard starts
   * from.
   */
  async gradedChapters(moduleId: number, caller: Caller) {
    await this.access.moduleFor(moduleId, caller);
    const graded = gradedChaptersOf(
      await this.moduleContent.chaptersOfModule(moduleId),
    );
    const weights = defaultLevelSignalWeights(
      Math.min(graded.length, DEFAULT_SIGNAL_CHAPTERS),
    );
    return {
      chapters: graded.map((chapter, i) => ({
        chapterId: chapter.chapterId,
        title: chapter.title,
        type: chapter.type,
        order: chapter.order,
        selected: i < weights.length,
        weightage: weights[i] ?? 0,
      })),
    };
  }

  // ─── Step 1: details ─────────────────────────────────────────────────

  /**
   * Creates a draft. Always a new assessment: a module can have many, and
   * an earlier one is never overwritten.
   *
   * The first in a module is its Baseline. That is decided here, under the
   * module's lock, so two instructors starting at the same moment cannot
   * both be told theirs is the first.
   */
  async create(dto: CreateAssessmentDto, caller: Caller) {
    const module = await this.access.moduleFor(dto.moduleId, caller);
    const chapters = await this.moduleContent.chaptersOfModule(module.moduleId);

    if (!chapters.some((c) => c.chapterId === dto.chapterId)) {
      throw fail(
        400,
        'CHAPTER_NOT_IN_MODULE',
        'That chapter is not part of this module.',
      );
    }
    if (!eligibilityOf(chapters).eligible) {
      throw fail(
        409,
        'MODULE_NOT_ELIGIBLE',
        "You can't create an adaptive assessment in this module yet. It needs a Quiz or Coding Problem chapter, or an Assessment chapter with at least one MCQ or coding problem.",
      );
    }

    const created = await this.db.transaction(async (tx) => {
      await lockModule(tx, module.moduleId);
      const [other] = await tx
        .select({ id: aiAssessment.id })
        .from(aiAssessment)
        .where(
          and(
            eq(aiAssessment.moduleId, module.moduleId),
            isNull(aiAssessment.deletedAt),
            madeByWizard(),
          ),
        )
        .limit(1);

      const [row] = await tx
        .insert(aiAssessment)
        .values({
          bootcampId: module.bootcampId,
          chapterId: dto.chapterId,
          moduleId: module.moduleId,
          title: dto.title.trim(),
          objective: dto.objective.trim(),
          expectedOutcomes: dto.expectedOutcomes.trim(),
          totalNumberOfQuestions: dto.questionsPerSet,
          // A column the earlier flow requires; it has no meaning here.
          totalQuestionsWithBuffer: Math.floor(dto.questionsPerSet * 2.25),
          isBaseline: !other,
          status: 'draft',
          wizardStep: 1,
          poolStatus: 'not_built',
          createdBy: caller.userId,
        })
        .returning();
      return row;
    });

    return this.detail(created, caller);
  }

  async get(id: number, caller: Caller) {
    return this.detail(await this.access.assessmentFor(id, caller), caller);
  }

  async updateDetails(id: number, dto: UpdateDetailsDto, caller: Caller) {
    const updated = await this.editing(id, caller, async (tx, assessment) => {
      const resized =
        dto.questionsPerSet !== undefined &&
        dto.questionsPerSet !== assessment.totalNumberOfQuestions;
      const [row] = await tx
        .update(aiAssessment)
        .set({
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.objective !== undefined
            ? { objective: dto.objective.trim() }
            : {}),
          ...(dto.expectedOutcomes !== undefined
            ? { expectedOutcomes: dto.expectedOutcomes.trim() }
            : {}),
          ...(resized
            ? {
                totalNumberOfQuestions: dto.questionsPerSet,
                totalQuestionsWithBuffer: Math.floor(
                  dto.questionsPerSet! * 2.25,
                ),
                // Sets built for the old size are no longer the assessment.
                ...this.outdated(assessment),
              }
            : {}),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(aiAssessment.id, assessment.id))
        .returning();
      return row;
    });
    return this.detail(updated, caller);
  }

  // ─── Step 2: topics, distribution, level signal ──────────────────────

  async proposeDistribution(
    id: number,
    dto: ProposeDistributionDto,
    caller: Caller,
  ) {
    const assessment = await this.access.assessmentFor(id, caller);
    return this.pool.propose(assessment, caller.orgId, dto.topicIds);
  }

  async checkDistribution(
    id: number,
    dto: CheckDistributionDto,
    caller: Caller,
  ) {
    const assessment = await this.access.assessmentFor(id, caller);
    return this.pool.check(
      assessment,
      caller.orgId,
      await this.namedDistribution(dto.distribution, caller),
    );
  }

  /**
   * Saves the table and the level signal, and returns the check.
   *
   * A table that is short, or does not add up, is saved all the same: the
   * instructor leaves this step to generate the missing questions and must
   * find it as they left it. Only building the pool insists on a table that
   * works. A level signal that is wrong is refused, because nothing later
   * would catch it before a student is given a set by it.
   */
  async saveBlueprint(id: number, dto: SaveBlueprintDto, caller: Caller) {
    const distribution = await this.namedDistribution(dto.distribution, caller);
    const levelSignal = dto.levelSignal?.length ? dto.levelSignal : null;

    // Checked before the edit takes its lock. The check reads the module's
    // chapters, and whether an assessment is a Baseline and which module it
    // is in never change, so nothing is lost by reading them unlocked - and
    // the transaction that follows needs no connection but its own.
    const described = await this.access.assessmentFor(id, caller);
    if (!described.isBaseline || levelSignal) {
      await this.assertLevelSignal(described, levelSignal ?? []);
    }

    const updated = await this.editing(id, caller, async (tx, assessment) => {
      const unchanged =
        sameTable(distribution, assessment.questionDistribution ?? null) &&
        sameSignal(levelSignal, assessment.levelSignal ?? null);
      const [row] = await tx
        .update(aiAssessment)
        .set({
          poolTopics: distribution.map((d) => ({
            id: d.topicId as number,
            name: d.topicName,
          })),
          questionDistribution: distribution.map((d) => ({
            topicId: d.topicId ?? null,
            topicName: d.topicName,
            easy: d.easy,
            medium: d.medium,
            hard: d.hard,
          })),
          levelSignal,
          wizardStep: Math.max(assessment.wizardStep ?? 1, 2),
          ...(unchanged ? {} : this.outdated(assessment)),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(aiAssessment.id, assessment.id))
        .returning();
      return row;
    });

    return {
      assessment: await this.detail(updated, caller),
      check: await this.pool.check(updated, caller.orgId, distribution),
    };
  }

  // ─── Steps 3 and 4: build, review ────────────────────────────────────

  async buildPool(id: number, caller: Caller) {
    // Built from the table as it stands under the lock, not as it stood
    // when the request arrived: a table saved in between is the one built.
    return this.editing(id, caller, (tx, assessment) =>
      this.pool.build(tx, assessment, caller.orgId),
    );
  }

  async sets(id: number, caller: Caller) {
    return this.pool.review(await this.access.assessmentFor(id, caller));
  }

  // ─── Step 5: settings ────────────────────────────────────────────────

  async updateSettings(id: number, dto: SettingsDto, caller: Caller) {
    const tracked = dto.proctoring.copyPaste || dto.proctoring.tabChange;
    if (tracked && dto.proctoring.maxViolations === undefined) {
      throw fail(
        400,
        'SETTINGS_INVALID',
        'Say after how many violations the attempt is submitted.',
        { fields: ['proctoring.maxViolations'] },
      );
    }

    const updated = await this.editing(id, caller, async (tx, assessment) => {
      const [row] = await tx
        .update(aiAssessment)
        .set({
          passingPercentage: dto.passingPercentage,
          timeLimitMinutes: dto.timeLimitMinutes,
          proctorCopyPaste: dto.proctoring.copyPaste,
          proctorTabChange: dto.proctoring.tabChange,
          // With nothing tracked there are no violations to count.
          maxViolations: tracked ? dto.proctoring.maxViolations! : null,
          wizardStep: Math.max(assessment.wizardStep ?? 1, 5),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(aiAssessment.id, assessment.id))
        .returning();
      return row;
    });
    return this.detail(updated, caller);
  }

  // ─── Step 6: publish ─────────────────────────────────────────────────

  /**
   * Publishes now, schedules, or saves as a draft.
   *
   * Before going out an assessment must have its sets and its settings, and
   * the times are checked against the clock at this moment - "the schedule
   * is checked again when you click". Each call records who saved and when;
   * among a module's scheduled and published assessments the one saved last
   * is the one students see.
   */
  async publish(id: number, dto: PublishDto, caller: Caller) {
    const updated = await this.editing(id, caller, async (tx, assessment) => {
      const now = new Date();
      const saved = {
        savedBy: caller.userId,
        savedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };

      if (dto.mode === 'draft') {
        const [row] = await tx
          .update(aiAssessment)
          .set({
            ...saved,
            status: 'draft',
            startDatetime: null,
            endDatetime: null,
            publishedAt: null,
          })
          .where(eq(aiAssessment.id, assessment.id))
          .returning();
        return row;
      }

      if (assessment.poolStatus !== 'built') {
        throw fail(
          409,
          'POOL_NOT_BUILT',
          assessment.poolStatus === 'stale'
            ? 'The assessment changed after its sets were built. Build the pool again before publishing.'
            : 'Build the pool before publishing.',
          { poolStatus: assessment.poolStatus },
        );
      }
      const missing = missingSettings(assessment);
      if (missing.length > 0) {
        throw fail(
          409,
          'SETTINGS_INCOMPLETE',
          'Complete the settings before publishing.',
          { missing },
        );
      }
      const problem = scheduleProblem(
        dto.mode,
        dto.startDatetime,
        dto.endDatetime,
        now,
      );
      if (problem) throw fail(400, problem.code, problem.message);

      const [row] = await tx
        .update(aiAssessment)
        .set({
          ...saved,
          wizardStep: 6,
          endDatetime: dto.endDatetime ? iso(dto.endDatetime) : null,
          ...(dto.mode === 'now'
            ? {
                status: 'published',
                startDatetime: now.toISOString(),
                publishedAt: now.toISOString(),
              }
            : {
                status: 'scheduled',
                startDatetime: iso(dto.startDatetime!),
                publishedAt: null,
              }),
        })
        .where(eq(aiAssessment.id, assessment.id))
        .returning();
      return row;
    });
    return this.detail(updated, caller);
  }

  /** "Change schedule": allowed until the assessment goes live. */
  async changeSchedule(id: number, dto: ChangeScheduleDto, caller: Caller) {
    const updated = await this.editing(id, caller, async (tx, assessment) => {
      if (assessment.status !== 'scheduled') {
        throw fail(
          409,
          'NOT_SCHEDULED',
          'Only a scheduled assessment has a schedule to change.',
        );
      }
      const problem = scheduleProblem(
        'schedule',
        dto.startDatetime,
        dto.endDatetime,
      );
      if (problem) throw fail(400, problem.code, problem.message);

      const [row] = await tx
        .update(aiAssessment)
        .set({
          startDatetime: iso(dto.startDatetime),
          endDatetime: iso(dto.endDatetime),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(aiAssessment.id, assessment.id))
        .returning();
      return row;
    });
    return this.detail(updated, caller);
  }

  /**
   * "End now": the way out of a live assessment. One published with no end
   * time could otherwise never be ended, edited or deleted.
   */
  async endNow(id: number, caller: Caller) {
    const ended = await this.db.transaction(async (tx) => {
      const assessment = await this.access.assessmentForEdit(tx, id, caller);
      if (displayStatusOf(assessment) !== 'published') {
        throw fail(409, 'NOT_LIVE', 'Only a live assessment can be ended.');
      }
      const now = new Date().toISOString();
      const [row] = await tx
        .update(aiAssessment)
        .set({ endDatetime: now, updatedAt: now })
        .where(eq(aiAssessment.id, assessment.id))
        .returning();
      return row;
    });
    // After the lock is released: scoring an attempt writes rows that point
    // at the assessment, and would wait on that lock for ever.
    await this.attempts.closeStarted(ended);
    return this.detail(ended, caller);
  }

  // ─── The module's assessments ────────────────────────────────────────

  /**
   * Every assessment of the module that is not deleted, newest first, with
   * which one students see and what became of the others.
   */
  async list(moduleId: number, caller: Caller) {
    const module = await this.access.moduleFor(moduleId, caller);
    const rows = await this.moduleAssessments(moduleId);
    const ids = rows.map((r) => r.id);

    const [attempts, names] = await Promise.all([
      ids.length
        ? this.db
            .select({
              assessmentId: studentAssessment.aiAssessmentId,
              count: sql<number>`count(*)::int`,
            })
            .from(studentAssessment)
            .where(
              and(
                inArray(studentAssessment.aiAssessmentId, ids),
                eq(studentAssessment.status, 1),
              ),
            )
            .groupBy(studentAssessment.aiAssessmentId)
        : [],
      this.userNames(rows.map((r) => r.savedBy ?? r.createdBy)),
    ]);
    const attempted = new Map(
      attempts.map((a): [number, number] => [a.assessmentId, Number(a.count)]),
    );

    const now = new Date();
    const current = pickCurrent(rows);
    const versions = versionsOf(rows);
    const person = (userId: number | null) =>
      userId === null ? null : { id: userId, name: names.get(userId) ?? null };

    return {
      moduleId: module.moduleId,
      moduleName: module.name,
      assessments: [...rows]
        .sort((a, b) => savedTimeOf(b) - savedTimeOf(a) || b.id - a.id)
        .map((a) => {
          const displayStatus = displayStatusOf(a, now);
          const visibility = visibilityOf(a, current?.id ?? null, now);
          const saver = a.savedBy ?? a.createdBy;
          return {
            id: a.id,
            title: a.title,
            version: versions.get(a.id) ?? 1,
            isBaseline: a.isBaseline,
            status: a.status,
            displayStatus,
            visibility,
            startDatetime: a.startDatetime,
            endDatetime: a.endDatetime,
            attempted: attempted.get(a.id) ?? 0,
            savedBy: person(saver),
            savedByMe: saver === caller.userId,
            savedAt: a.savedAt ?? a.updatedAt ?? a.createdAt,
            // While students are taking it, an assessment cannot be removed.
            canDelete: displayStatus !== 'published',
            // Who saved the version that hid this one, for the banner.
            supersededBy:
              visibility === 'hidden_newer_saved' && current
                ? {
                    id: current.id,
                    savedBy: person(current.savedBy ?? current.createdBy),
                    savedAt: current.savedAt,
                  }
                : null,
          };
        }),
    };
  }

  /**
   * Deletes an assessment so that it is gone for staff and students, while
   * everything students did in it stays: their attempts, answers and the
   * grades that came from them. The row is marked, not removed.
   */
  async remove(id: number, dto: DeleteAssessmentDto, caller: Caller) {
    const assessment = await this.access.assessmentFor(id, caller);
    if (dto.confirm !== true) {
      throw fail(
        400,
        'CONFIRMATION_REQUIRED',
        'Confirm that you understand this assessment will be deleted.',
      );
    }
    if (displayStatusOf(assessment) === 'published') {
      throw fail(
        409,
        'ASSESSMENT_LIVE_LOCKED',
        'This assessment is live. It can be deleted after it ends.',
      );
    }

    // Once deleted, nothing reads this assessment again, so an attempt a
    // student started and never submitted is scored now, from what they
    // saved. Left open, it would never count toward their module grade.
    await this.attempts.closeStarted(assessment);

    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(studentAssessment)
      .where(
        and(
          eq(studentAssessment.aiAssessmentId, assessment.id),
          eq(studentAssessment.status, 1),
        ),
      );
    await this.db
      .update(aiAssessment)
      .set({
        deletedAt: new Date().toISOString(),
        deletedBy: caller.userId,
      })
      .where(eq(aiAssessment.id, assessment.id));

    return {
      deleted: true,
      id: assessment.id,
      title: assessment.title,
      attempted: Number(count),
      wasBaseline: assessment.isBaseline,
    };
  }

  // ─── Shared ──────────────────────────────────────────────────────────

  /**
   * Runs an edit against the assessment as it is at this moment.
   *
   * The row is locked for the length of the edit, so two edits of one
   * assessment - or an edit and a build - take turns. Each decides from
   * what the other left, never from a row the other is about to change.
   */
  private editing<T>(
    id: number,
    caller: Caller,
    edit: (tx: Tx, assessment: AssessmentRow) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      const assessment = await this.access.assessmentForEdit(tx, id, caller);
      this.assertEditable(assessment);
      return edit(tx, assessment);
    });
  }

  /**
   * What an edit sets when it makes built sets out of date.
   *
   * The sets are marked stale. A scheduled assessment also returns to
   * draft: it was scheduled on the strength of sets that are no longer its
   * own, and left alone it would open with them and then be locked. The
   * pool is built again and it is published again, as when it was first
   * scheduled.
   */
  private outdated(assessment: AssessmentRow) {
    if (assessment.poolStatus !== 'built') return {};
    return {
      poolStatus: 'stale',
      ...(assessment.status === 'draft'
        ? {}
        : {
            status: 'draft',
            startDatetime: null,
            endDatetime: null,
            publishedAt: null,
          }),
    };
  }

  /** Refuses an edit once the assessment is live: students are on its sets. */
  private assertEditable(assessment: AssessmentRow) {
    if (isLocked(displayStatusOf(assessment))) {
      throw fail(
        409,
        'ASSESSMENT_LIVE_LOCKED',
        'Editing is locked once an assessment goes live.',
      );
    }
  }

  /** The module's assessments that the wizard made and are not deleted. */
  private moduleAssessments(moduleId: number) {
    return this.db
      .select()
      .from(aiAssessment)
      .where(
        and(
          eq(aiAssessment.moduleId, moduleId),
          isNull(aiAssessment.deletedAt),
          madeByWizard(),
        ),
      );
  }

  private async userNames(
    ids: Array<number | null>,
  ): Promise<Map<number, string>> {
    const wanted = [...new Set(ids.filter((id): id is number => id !== null))];
    if (wanted.length === 0) return new Map();
    const rows = await this.db
      .select({ id: usersRO.id, name: usersRO.name })
      .from(usersRO)
      .where(inArray(usersRO.id, wanted));
    return new Map(rows.map((r) => [Number(r.id), r.name ?? '']));
  }

  /** The table's rows with each topic's name read from the org's own list. */
  private async namedDistribution(
    rows: DistributionRowDto[],
    caller: Caller,
  ): Promise<TopicDistribution[]> {
    const topics = await this.pool.resolveTopics(
      caller.orgId,
      rows.map((r) => r.topicId),
    );
    return rows.map((r, i) => ({
      topicId: r.topicId,
      topicName: topics[i].topicName,
      easy: r.easy,
      medium: r.medium,
      hard: r.hard,
    }));
  }

  /**
   * Refuses a level signal whose weights are wrong or that counts a chapter
   * which is not a graded chapter of this module.
   */
  private async assertLevelSignal(
    assessment: AssessmentRow,
    entries: Array<{ chapterId: number; weightage: number }>,
  ) {
    const problems = levelSignalProblems(entries);
    if (assessment.moduleId !== null && entries.length > 0) {
      const graded = new Set(
        gradedChaptersOf(
          await this.moduleContent.chaptersOfModule(assessment.moduleId),
        ).map((c) => c.chapterId),
      );
      for (const entry of entries) {
        if (!graded.has(entry.chapterId)) {
          problems.push(
            `Chapter ${entry.chapterId} is not a graded chapter of this module.`,
          );
        }
      }
    }
    if (problems.length > 0) {
      throw fail(400, 'LEVEL_SIGNAL_INVALID', problems[0], { problems });
    }
  }

  /**
   * How many questions generation has added for this assessment since its
   * draft was last saved - the "28 new questions are now available" line.
   */
  private async questionsAddedSinceSave(assessment: AssessmentRow) {
    if (!assessment.updatedAt) return 0;
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(zuvyQuestions)
      .innerJoin(
        questionGenerationRequests,
        eq(questionGenerationRequests.id, zuvyQuestions.generationRequestId),
      )
      .where(
        and(
          eq(questionGenerationRequests.sourceAssessmentId, assessment.id),
          gte(questionGenerationRequests.createdAt, assessment.updatedAt),
        ),
      );
    return Number(row?.count ?? 0);
  }

  /** One assessment, with everything its pages show. */
  private async detail(assessment: AssessmentRow, caller: Caller) {
    const now = new Date();
    const displayStatus = displayStatusOf(assessment, now);
    const distribution = assessment.questionDistribution ?? [];
    const signal = assessment.levelSignal ?? [];

    const [chapters, sets, siblings, names, added] = await Promise.all([
      signal.length > 0 && assessment.moduleId !== null
        ? this.moduleContent.chaptersOfModule(assessment.moduleId)
        : [],
      assessment.poolStatus === 'not_built'
        ? []
        : this.pool.setIds(assessment.id),
      assessment.moduleId === null
        ? [assessment]
        : this.moduleAssessments(assessment.moduleId),
      this.userNames([assessment.savedBy, assessment.createdBy]),
      this.questionsAddedSinceSave(assessment),
    ]);

    const plan = planPool(
      distribution,
      assessment.totalNumberOfQuestions,
      setCountFor(assessment.isBaseline),
    );
    const chapterById = new Map(
      gradedChaptersOf(chapters).map((c) => [c.chapterId, c]),
    );
    const current = pickCurrent(siblings);
    const saver = assessment.savedBy ?? assessment.createdBy;

    return {
      id: assessment.id,
      bootcampId: assessment.bootcampId,
      moduleId: assessment.moduleId,
      chapterId: assessment.chapterId,
      title: assessment.title,
      objective: assessment.objective,
      expectedOutcomes: assessment.expectedOutcomes,
      questionsPerSet: assessment.totalNumberOfQuestions,
      isBaseline: assessment.isBaseline,
      status: assessment.status,
      displayStatus,
      locked: isLocked(displayStatus),
      wizardStep: assessment.wizardStep ?? 1,
      topics: distribution.map((d) => ({
        topicId: d.topicId,
        topicName: d.topicName,
      })),
      distribution,
      levelSignal: signal.map((entry) => ({
        chapterId: entry.chapterId,
        title: chapterById.get(entry.chapterId)?.title ?? null,
        type: chapterById.get(entry.chapterId)?.type ?? null,
        weightage: entry.weightage,
      })),
      pool: {
        status: assessment.poolStatus,
        builtAt: assessment.poolBuiltAt,
        setCount: plan.sets,
        common: plan.common,
        unique: plan.unique,
        mixPerSet: plan.mixPerSet,
        sets,
      },
      settings: {
        passingPercentage: assessment.passingPercentage,
        timeLimitMinutes: assessment.timeLimitMinutes,
        proctoring: {
          copyPaste: assessment.proctorCopyPaste,
          tabChange: assessment.proctorTabChange,
          maxViolations: assessment.maxViolations,
        },
      },
      schedule: {
        startDatetime: assessment.startDatetime,
        endDatetime: assessment.endDatetime,
      },
      visibility: visibilityOf(assessment, current?.id ?? null, now),
      savedBy:
        saver === null ? null : { id: saver, name: names.get(saver) ?? null },
      savedByMe: saver === caller.userId,
      savedAt: assessment.savedAt,
      questionsAddedSinceSave: added,
    };
  }
}
