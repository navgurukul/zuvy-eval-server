import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CreateTopicDto } from './dto/create-topic.dto';
import { UpdateTopicDto } from './dto/update-topic.dto';
import { AddSubtopicDto } from './dto/add-subtopic.dto';
import { DRIZZLE_DB } from 'src/db/constant';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { topic } from './db/topic.schema';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  normalizeTopicName,
  topicNameEquals,
  topicNameKey,
  topicNamesMatch,
} from './topic-name.util';
import { fail } from 'src/adaptive-assessment/errors';
import { aiAssessment } from 'src/db/schema/ai-assessment';

/** First key of the advisory lock taken to add a topic; the org is the second. */
const TOPIC_LOCK_NAMESPACE = 7303;

/**
 * One topic of each name: the oldest, or the one asked for by id.
 *
 * Until December 2026 nothing stopped a name being added again, and one org
 * has "html" fourteen times over. Questions belong to a topic by its name, so
 * every copy listed the same questions with the same counts, and a picker
 * showed the topic fourteen times. A new copy is refused now; this keeps the
 * old ones out of the lists. The rows stay, and each still answers to its id.
 */
function oneOfEachName<T extends { id: number; name: string }>(
  rows: T[],
  askedFor?: number,
): T[] {
  const kept = new Map<string, T>();
  for (const row of rows) {
    const key = topicNameKey(row.name);
    const seen = kept.get(key);
    // Setting a key again keeps its place, so the list keeps its order.
    if (
      !seen ||
      row.id === askedFor ||
      (seen.id !== askedFor && row.id < seen.id)
    ) {
      kept.set(key, row);
    }
  }
  return [...kept.values()];
}

@Injectable()
export class TopicService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase) {}

  async create(orgId: number, createTopicDto: CreateTopicDto) {
    const scopedOrgId = this.requireOrgId(orgId);
    const name = normalizeTopicName(createTopicDto?.name);
    if (!name) {
      throw new BadRequestException('Topic name cannot be empty');
    }

    // One list for the Question Bank, generation and assessments: a topic
    // exists once per org however it is cased or spaced. Additions in one
    // org take turns, so the same name added twice at once - a double click
    // on "+ Add topic" - cannot get past the check both times.
    const created = await this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${TOPIC_LOCK_NAMESPACE}::int4, ${scopedOrgId}::int4)`,
      );
      const [existing] = await tx
        .select({ id: topic.id, name: topic.name })
        .from(topic)
        .where(
          and(eq(topic.orgId, scopedOrgId), topicNameEquals(topic.name, name)),
        )
        // The oldest of that name: the one the lists show, to select instead.
        .orderBy(asc(topic.id))
        .limit(1);
      if (existing) {
        throw fail(
          409,
          'TOPIC_EXISTS',
          `The topic "${existing.name}" already exists.`,
          { topicId: existing.id, name: existing.name },
        );
      }
      const [row] = await tx
        .insert(topic)
        .values({
          orgId: scopedOrgId,
          name,
          description: createTopicDto.description ?? null,
          subtopic: createTopicDto.subtopic ?? null,
        })
        .returning();
      return row;
    });
    return this.withNormalizedSubtopics(created);
  }

  async findAll(orgId: number) {
    const scopedOrgId = this.requireOrgId(orgId);
    const topics = await this.db
      .select({
        id: topic.id,
        orgId: topic.orgId,
        name: topic.name,
        description: topic.description,
        subtopic: topic.subtopic,
        createdAt: topic.createdAt,
        updatedAt: topic.updatedAt,
      })
      .from(topic)
      .where(eq(topic.orgId, scopedOrgId));
    return oneOfEachName(topics).map((row) =>
      this.withNormalizedSubtopics(row),
    );
  }

  async findOne(orgId: number, id: number) {
    const scopedOrgId = this.requireOrgId(orgId);
    const [row] = await this.db
      .select({
        id: topic.id,
        orgId: topic.orgId,
        name: topic.name,
        description: topic.description,
        subtopic: topic.subtopic,
        createdAt: topic.createdAt,
        updatedAt: topic.updatedAt,
      })
      .from(topic)
      .where(and(eq(topic.id, id), eq(topic.orgId, scopedOrgId)))
      .limit(1);
    if (!row) throw new NotFoundException(`Topic with id=${id} not found`);
    return this.withNormalizedSubtopics(row);
  }

  async update(orgId: number, id: number, updateTopicDto: UpdateTopicDto) {
    const scopedOrgId = this.requireOrgId(orgId);
    const name =
      updateTopicDto.name === undefined
        ? undefined
        : normalizeTopicName(updateTopicDto.name);
    if (name !== undefined && !name) {
      throw new BadRequestException('Topic name cannot be empty');
    }

    const updated = await this.db.transaction(async (tx) => {
      if (name !== undefined) {
        // A rename is held to the same rule as an addition: it may not turn
        // this topic into a second one of a name the org already has.
        await tx.execute(
          sql`select pg_advisory_xact_lock(${TOPIC_LOCK_NAMESPACE}::int4, ${scopedOrgId}::int4)`,
        );
        const [other] = await tx
          .select({ id: topic.id, name: topic.name })
          .from(topic)
          .where(
            and(
              eq(topic.orgId, scopedOrgId),
              topicNameEquals(topic.name, name),
              ne(topic.id, id),
            ),
          )
          .limit(1);
        if (other) {
          throw fail(
            409,
            'TOPIC_EXISTS',
            `The topic "${other.name}" already exists.`,
            { topicId: other.id, name: other.name },
          );
        }
        // Questions and assessment tables find a topic by its name. A change
        // of case or spacing still finds them; a new name would not, and the
        // topic would show no questions and could then be deleted.
        const [current] = await tx
          .select({ name: topic.name })
          .from(topic)
          .where(and(eq(topic.id, id), eq(topic.orgId, scopedOrgId)))
          .limit(1);
        if (current && topicNameKey(current.name) !== topicNameKey(name)) {
          await this.assertUnused(tx, scopedOrgId, id, current.name, 'renamed');
        }
      }
      const [row] = await tx
        .update(topic)
        .set({
          ...(name !== undefined ? { name } : {}),
          ...(updateTopicDto.description !== undefined
            ? { description: updateTopicDto.description }
            : {}),
          ...(updateTopicDto.subtopic !== undefined
            ? { subtopic: updateTopicDto.subtopic }
            : {}),
          updatedAt: new Date().toISOString(),
        })
        .where(and(eq(topic.id, id), eq(topic.orgId, scopedOrgId)))
        .returning();
      return row;
    });
    if (!updated) throw new NotFoundException(`Topic with id=${id} not found`);
    return this.withNormalizedSubtopics(updated);
  }

  async addSubtopic(orgId: number, id: number, addSubtopicDto: AddSubtopicDto) {
    const scopedOrgId = this.requireOrgId(orgId);
    const name = addSubtopicDto.subtopic.trim();
    if (!name) {
      throw new BadRequestException('Subtopic name cannot be empty');
    }

    const existingTopic = await this.findOne(scopedOrgId, id);
    const existingSubtopics = this.normalizeSubtopics(existingTopic.subtopic);
    const duplicate = existingSubtopics.some(
      (subtopicName) => subtopicName.toLocaleLowerCase() === name.toLocaleLowerCase(),
    );
    if (duplicate) {
      throw new BadRequestException(`Subtopic \"${name}\" already exists`);
    }

    const [updated] = await this.db
      .update(topic)
      .set({
        subtopic: [...existingSubtopics, name],
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(topic.id, id), eq(topic.orgId, scopedOrgId)))
      .returning();
    if (!updated) throw new NotFoundException(`Topic with id=${id} not found`);
    return this.withNormalizedSubtopics(updated);
  }

  async remove(orgId: number, id: number) {
    const scopedOrgId = this.requireOrgId(orgId);
    const existing = await this.findOne(scopedOrgId, id);

    await this.assertUnused(this.db, scopedOrgId, id, existing.name, 'deleted');

    const [deleted] = await this.db
      .delete(topic)
      .where(and(eq(topic.id, id), eq(topic.orgId, scopedOrgId)))
      .returning({ id: topic.id });
    if (!deleted) throw new NotFoundException(`Topic with id=${id} not found`);
    return { id: deleted.id, deleted: true };
  }

  /**
   * Refuses while the topic has questions or an assessment has it selected.
   *
   * A topic is how questions are found and what an assessment's table is
   * made of, both by its name. Deleting or renaming one that either still
   * leans on would leave questions no picker can reach, and a table naming a
   * topic that is gone.
   */
  private async assertUnused(
    db: Pick<NodePgDatabase, 'select'>,
    orgId: number,
    id: number,
    name: string,
    action: 'deleted' | 'renamed',
  ) {
    const [held] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(zuvyQuestions)
      .where(
        and(
          eq(zuvyQuestions.orgId, orgId),
          topicNameEquals(zuvyQuestions.topicName, name),
        ),
      );
    const assessments = await db
      .select({ id: aiAssessment.id, title: aiAssessment.title })
      .from(aiAssessment)
      .where(
        and(
          isNull(aiAssessment.deletedAt),
          sql`${aiAssessment.questionDistribution} @> ${JSON.stringify([{ topicId: id }])}::jsonb`,
        ),
      );
    const questions = Number(held?.count ?? 0);
    if (questions > 0 || assessments.length > 0) {
      throw fail(
        409,
        'TOPIC_IN_USE',
        questions > 0
          ? `"${name}" has ${questions} question(s) in the Question Bank and cannot be ${action}.`
          : `"${name}" is selected in ${assessments.map((a) => a.title).join(', ')} and cannot be ${action}.`,
        { questions, assessments },
      );
    }
  }

  private requireOrgId(orgId: number): number {
    if (!Number.isInteger(orgId) || orgId <= 0) {
      throw new BadRequestException('orgId is required');
    }
    return orgId;
  }

  private normalizeSubtopics(value: unknown): string[] {
    if (!value) return [];

    // Accept arrays too, so older/newer clients can safely migrate to a
    // simple list of names without losing their existing concepts.
    if (Array.isArray(value)) {
      return value.reduce<string[]>((subtopics, subtopic) => {
        if (typeof subtopic === 'string' && subtopic.trim()) {
          subtopics.push(subtopic.trim());
        }
        return subtopics;
      }, []);
    }

    if (typeof value === 'object') {
      return Object.keys(value as Record<string, unknown>).reduce<string[]>(
        (subtopics, name) => {
          if (name.trim()) {
            subtopics.push(name.trim());
          }
          return subtopics;
        },
        [],
      );
    }

    return [];
  }

  private withNormalizedSubtopics<T extends { subtopic: unknown }>(row: T) {
    return { ...row, subtopic: this.normalizeSubtopics(row.subtopic) };
  }

  async resolveTagsFromChapterIds(
    orgId: number,
    body: { chapterIds: number[]; bootcampId?: number; moduleId: number },
    authorization?: string,
  ) {
    this.requireOrgId(orgId);
    const { chapterIds, bootcampId, moduleId } = body;
    if (!Array.isArray(chapterIds) || chapterIds.length === 0) {
      throw new BadRequestException('chapterIds must be a non-empty array');
    }

    const ZUVY_BASE = process.env.ZUVY_LEGACY_BASE_URL
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authorization) headers['Authorization'] = authorization;

    // Step 1: Resolve topicId for each chapterId via allChaptersOfModule
    const allChaptersRaw = await fetch(`${ZUVY_BASE}/Content/allChaptersOfModule/${moduleId}`, { headers })
      .then((res) => res.json() as Promise<{ chapterWithTopic?: Array<{ chapterId: number; topicId: number }> }>)
      .catch(() => ({ chapterWithTopic: [] }));

    const chapterTopicMap = new Map<number, number>();
    for (const entry of allChaptersRaw?.chapterWithTopic ?? []) {
      chapterTopicMap.set(entry.chapterId, entry.topicId);
    }

    // Step 2: Fetch chapter details in parallel using the resolved topicId per chapter
    const chapterDetailsResponses = await Promise.all(
      chapterIds.map((chapterId) => {
        const topicId = chapterTopicMap.get(chapterId);
        const params = new URLSearchParams();
        if (bootcampId != null) params.set('bootcampId', String(bootcampId));
        params.set('moduleId', String(moduleId));
        if (topicId != null) params.set('topicId', String(topicId));
        const qs = params.toString() ? '?' + params.toString() : '';
        return fetch(`${ZUVY_BASE}/Content/chapterDetailsById/${chapterId}${qs}`, { headers })
          .then((res) => res.json() as Promise<Record<string, unknown>>)
          .catch(() => ({} as Record<string, unknown>));
      }),
    );

    // Step 3: Collect tagIds from quizQuestionDetails[].tagId
    const tagIdSet = new Set<number>();
    for (const detail of chapterDetailsResponses) {
      if (detail?.statusCode && Number(detail.statusCode) >= 400) continue;
      const quizDetails = Array.isArray(detail?.quizQuestionDetails)
        ? (detail.quizQuestionDetails as { tagId?: number }[])
        : [];
      for (const q of quizDetails) {
        if (typeof q.tagId === 'number') tagIdSet.add(q.tagId);
      }
    }

    if (tagIdSet.size === 0) return [];

    // Step 4: Fetch all tags and return only those matching the collected tagIds
    const allTagsRaw = await fetch(`${ZUVY_BASE}/Content/allTags`, { headers })
      .then((res) => res.json() as Promise<{ allTags?: Array<{ id: number; tagName?: string }> }>);
    const allTags = Array.isArray(allTagsRaw?.allTags) ? allTagsRaw.allTags : [];

    return allTags
      .filter((t) => tagIdSet.has(t.id))
      .map((t) => ({ tagId: t.id, topicName: t.tagName }));
  }

  async getAllTopicsWithDifficultyLevels(orgId: number, search?: string, id?: number, limit?: number, offset?: number) {
    const scopedOrgId = this.requireOrgId(orgId);
    const conditions: any[] = [eq(topic.orgId, scopedOrgId)];
    const hasSearch = !!(search && search.trim());
    const trimmed = hasSearch ? search!.trim() : '';
    const pattern = hasSearch ? `%${trimmed.toLowerCase()}%` : null;

    if (id != null && !Number.isNaN(Number(id))) {
      // If both id and search provided, match either by name LIKE or by id
      if (hasSearch) {
        conditions.push(sql`(LOWER(${topic.name}) LIKE ${pattern} OR ${topic.id} = ${id})`);
      } else {
        conditions.push(eq(topic.id, id));
      }
    } else if (hasSearch) {
      conditions.push(sql`LOWER(${topic.name}) LIKE ${pattern}`);
    }

    const topicQuestions = await this.db
      .select({
        id: topic.id,
        name: topic.name,
        createdAt: topic.createdAt,
        // Null for the one row a topic with no questions comes back as.
        questionId: zuvyQuestions.id,
        difficulty: zuvyQuestions.difficulty,
      })
      .from(topic)
      .leftJoin(
        zuvyQuestions,
        and(
          topicNamesMatch(topic.name, zuvyQuestions.topicName),
          eq(zuvyQuestions.orgId, scopedOrgId),
        ),
      )
      .where(and(...conditions));

    const topicsById = new Map<
      number,
      {
        id: number;
        name: string;
        /** So a picker can mark a topic added a moment ago as New. */
        createdAt: string | null;
        /** Every question of the topic, whatever its difficulty. */
        total: number;
        difficultyLevel: { easy: number; medium: number; hard: number };
      }
    >();

    for (const { id, name, createdAt, questionId, difficulty } of topicQuestions) {
      const topicWithDifficulty = topicsById.get(id) ?? {
        id,
        name,
        createdAt,
        total: 0,
        difficultyLevel: { easy: 0, medium: 0, hard: 0 },
      };
      if (questionId !== null) topicWithDifficulty.total += 1;
      const normalizedDifficulty = difficulty?.trim().toLowerCase();

      if (normalizedDifficulty === 'easy') topicWithDifficulty.difficultyLevel.easy += 1;
      if (normalizedDifficulty === 'medium') topicWithDifficulty.difficultyLevel.medium += 1;
      if (normalizedDifficulty === 'hard') topicWithDifficulty.difficultyLevel.hard += 1;

      topicsById.set(id, topicWithDifficulty);
    }

    let results = oneOfEachName(
      [...topicsById.values()],
      id != null && !Number.isNaN(Number(id)) ? Number(id) : undefined,
    );

    // Apply offset then limit for pagination
    if (typeof offset === 'number' && offset > 0) {
      results = results.slice(offset);
    }
    if (typeof limit === 'number' && limit >= 0) {
      results = results.slice(0, limit);
    }

    return results;
  }
}