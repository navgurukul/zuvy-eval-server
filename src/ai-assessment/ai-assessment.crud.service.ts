import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreateAiAssessmentDto } from './dto/create-ai-assessment.dto';
import { UpdateAiAssessmentDto } from './dto/update-ai-assessment.dto';
import { GenerateAssessmentDto } from './dto/create-ai-assessment.dto';
import { zuvyBatchEnrollments, users } from 'src/db/schema/parentSchema';
import { questionStudentAnswerRelation } from 'src/db/schema/questionStdAns';
import { studentLevelRelation } from 'src/db/schema/studentLevel';
import { levels } from 'src/db/schema/level';
import {
  aiAssessment,
  inOrg,
  madeByEarlierFlow,
} from 'src/db/schema/ai-assessment';
import { zuvyBootcampsRO } from 'src/db/schema/zuvy-readonly.schema';
import { aiAssessmentQuestionSets } from './ai-assessment.question-set.schema';
import { correctAnswers } from 'src/db/schema/correctAns';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import { SubmitAssessmentDto } from './dto/create-ai-assessment.dto';
import { LlmService } from 'src/llm/llm.service';
import {
  answerEvaluationPrompt,
  generateMcqPrompt,
} from './system_prompts/system_prompts';
import { parseLlmEvaluation } from 'src/llm/llm_response_parsers/evaluationParser';
import { QuestionEvaluationService } from 'src/questions-by-llm/question-evaluation.service';
import { eq, and, desc, inArray, ne, sum } from 'drizzle-orm';
import { parseLlmMcq } from 'src/llm/llm_response_parsers/mcqParser';
import { QuestionsByLlmService } from 'src/questions-by-llm/questions-by-llm.service';
import { DRIZZLE_DB } from 'src/db/constant';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { LLMUsageService } from 'src/llm/llmUsage.service';
import { StorageService } from 'src/storage/storage.service';
import { AiAssessmentService } from './ai-assessment.service';
// import { encode } from '@toon-format/toon';

@Injectable()
export class AiAssessmentCrudService {
  private readonly logger = new Logger(AiAssessmentCrudService.name);
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly questionByLlmService: QuestionsByLlmService,
    private readonly llmService: LlmService,
    private readonly aiAssessmentService: AiAssessmentService,
  ) {}

  //  async getTopicsOfAssessments(assessmentIds: number[]) {
  //   try {
  //     if (!assessmentIds || assessmentIds.length === 0) {
  //       return [];
  //     }

  //     const topicsData = await this.db
  //       .select({
  //         id: aiAssessment.id,
  //         topics: aiAssessment.topics,
  //       })
  //       .from(aiAssessment)
  //       .where(inArray(aiAssessment.id, assessmentIds));

  //     return topicsData;
  //   } catch (error) {
  //     this.logger.error('Error fetching topics of assessments:', error);
  //     throw new InternalServerErrorException(
  //       'Failed to fetch topics of assessments',
  //     );
  //   }
  // }

  async findAll(
    userId: number,
    orgId: number | null,
    bootcampId?: number | string,
    chapterId?: number | string,
    moduleId?: number | string,
    status?: string,
  ) {
    const query = this.db.select().from(aiAssessment);

    const parsedBootcampId =
      bootcampId === undefined || bootcampId === null || bootcampId === ''
        ? undefined
        : Number(bootcampId);
    const parsedChapterId =
      chapterId === undefined || chapterId === null || chapterId === ''
        ? undefined
        : Number(chapterId);
    const parsedModuleId =
      moduleId === undefined || moduleId === null || moduleId === ''
        ? undefined
        : Number(moduleId);

    const hasBootcampFilter =
      typeof parsedBootcampId === 'number' && !Number.isNaN(parsedBootcampId);
    const hasChapterFilter =
      typeof parsedChapterId === 'number' && !Number.isNaN(parsedChapterId);
    const hasModuleFilter =
      typeof parsedModuleId === 'number' && !Number.isNaN(parsedModuleId);

    const validStatuses = ['draft', 'scheduled', 'published'] as const;
    const normalizedStatus = status?.trim().toLowerCase();
    const hasStatusFilter =
      !!normalizedStatus &&
      (validStatuses as readonly string[]).includes(normalizedStatus);

    const conditions = [
      madeByEarlierFlow(),
      // Every org's assessments, drafts included, used to be listed to
      // whoever asked.
      inOrg(orgId),
      hasBootcampFilter
        ? eq(aiAssessment.bootcampId, parsedBootcampId)
        : undefined,
      hasChapterFilter
        ? eq(aiAssessment.chapterId, parsedChapterId)
        : undefined,
      hasModuleFilter ? eq(aiAssessment.moduleId, parsedModuleId) : undefined,
      hasStatusFilter
        ? eq(aiAssessment.status, normalizedStatus as any)
        : undefined,
    ].filter(Boolean);

    if (conditions.length > 0) {
      return query.where(and(...(conditions as any)));
    }

    return query;
  }

  async getDistinctLevelsByAssessment(
    aiAssessmentId: number,
    bootcampId: number,
  ) {
    const results = await this.db
      .select({
        id: levels.id,
        grade: levels.grade,
        scoreRange: levels.scoreRange,
        scoreMin: levels.scoreMin,
        scoreMax: levels.scoreMax,
        hardship: levels.hardship,
        meaning: levels.meaning,
        createdAt: levels.createdAt,
        updatedAt: levels.updatedAt,
      })
      .from(studentLevelRelation)
      .innerJoin(levels, eq(levels.id, studentLevelRelation.levelId))
      .where(eq(studentLevelRelation.bootcampId, bootcampId))
      .groupBy(levels.id);

    return results;
  }

  async getTotalQuestions(assessmentIds: number[]) {
    try {
      if (!assessmentIds || assessmentIds.length === 0) return 0;

      const [result] = await this.db
        .select({
          totalQuestions: sum(aiAssessment.totalNumberOfQuestions).as(
            'totalQuestions',
          ),
        })
        .from(aiAssessment)
        .where(inArray(aiAssessment.id, assessmentIds));

      return Number(result?.totalQuestions || 0);
    } catch (error) {
      this.logger.error('Error fetching total questions:', error);
      throw new InternalServerErrorException('Failed to fetch total questions');
    }
  }

  async generateMcqPromptsForEachLevel(
    levels,
    aiAssessmentId,
    allQuestions,
    topicOfCurrentAssessment,
    totalQuestions,
  ) {
    // const systemPrompts = [];
    if (levels.length == 0) {
      const levelDescription = 'Base Level.';
      // const audience = 'student';
      let previous_mcqs_str;
      const baseLinePrompt = '';
      if (allQuestions.length == 0) {
        previous_mcqs_str =
          'There is no previous assessment for your reference. This is a base line assessment. Hence produce average level questions on the selected topics.';
      } else {
        previous_mcqs_str = JSON.stringify(allQuestions);
      }

      const prompt = generateMcqPrompt(
        'Beginners Level.',
        levelDescription,
        // audience,
        previous_mcqs_str,
        topicOfCurrentAssessment,
        totalQuestions,
      );

      const aiResponse = await this.llmService.generateCompletion(prompt);
      const aiUsage = await this.aiAssessmentService.saveTokenUsage(
        aiAssessmentId,
        aiResponse,
      );
      const parsedAiResponse = await parseLlmMcq(aiResponse.text);
      await this.questionByLlmService.create(
        { questions: parsedAiResponse.evaluations, levelId: null },
        aiAssessmentId,
      );
    }
    for (const level of levels) {
      const levelName = level.grade;
      const levelDescription =
        level.meaning || `${levelName} — ${level.scoreRange}`;
      // const audience = 'student';
      let previous_mcqs_str;
      const baseLinePrompt = '';
      if (allQuestions.length == 0) {
        previous_mcqs_str =
          'There is no previous assessment for your reference. This is a base line assessment. Hence produce average level questions on the selected topics.';
      } else {
        previous_mcqs_str = JSON.stringify(allQuestions);
      }

      const prompt = generateMcqPrompt(
        levelName,
        levelDescription,
        // audience,
        previous_mcqs_str,
        topicOfCurrentAssessment,
        totalQuestions,
      );

      const aiResponse = await this.llmService.generateCompletion(prompt);
      const aiUsage = await this.aiAssessmentService.saveTokenUsage(
        aiAssessmentId,
        aiResponse,
      );
      const parsedAiResponse = await parseLlmMcq(aiResponse.text);
      await this.questionByLlmService.create(
        { questions: parsedAiResponse.evaluations, levelId: level.id },
        aiAssessmentId,
      );
      // systemPrompts.push({
      //   levelId: level.id,
      //   grade: level.grade,
      //   prompt,
      // });
    }
    // return systemPrompts;
  }

  // async generate(userId, generateAssessmentDto: GenerateAssessmentDto) {
  //   const { aiAssessmentId, bootcampId } = generateAssessmentDto;
  //   const distinctLevels =
  //     await this.getDistinctLevelsByAssessment(aiAssessmentId, bootcampId);
  //   const allAssessmentOfABootcamp = await this.findAll(
  //     userId,
  //     generateAssessmentDto.bootcampId,
  //   );
  //   const assessmentIds = allAssessmentOfABootcamp.map((a) => a.id);
  //   const allQuestionsOfAllAssessmentsInABootcamp =
  //     await this.questionByLlmService.getAllLlmQuestionsOfAllAssessments(
  //       assessmentIds,
  //     );
  //   const topicOfCurrentAssessment = await this.getTopicsOfAssessments([
  //     generateAssessmentDto.aiAssessmentId,
  //   ]);
  //   const totalQuestions = await this.getTotalQuestions([
  //     generateAssessmentDto.aiAssessmentId,
  //   ]);
  //   await this.generateMcqPromptsForEachLevel(
  //     distinctLevels,
  //     aiAssessmentId,
  //     allQuestionsOfAllAssessmentsInABootcamp,
  //     topicOfCurrentAssessment[0].topics,
  //     totalQuestions,
  //   );
  // }

  // async create(userId, createAiAssessmentDto: CreateAiAssessmentDto) {
  //   try {
  //       const { inserted, enrolledStudentsCount } = await this.db.transaction(
  //       async (tx) => {
  //           const scope = createAiAssessmentDto.scope ?? 'bootcamp';
  //           const payload: any = {
  //             bootcampId: createAiAssessmentDto.bootcampId,
  //             scope,
  //             domainId: scope === 'domain' ? createAiAssessmentDto.domainId ?? null : null,
  //             title: createAiAssessmentDto.title,
  //             description: createAiAssessmentDto.description ?? null,
  //             topics: createAiAssessmentDto.topics,
  //             audience: createAiAssessmentDto.audience ?? null,
  //             totalNumberOfQuestions:
  //                 createAiAssessmentDto.totalNumberOfQuestions,
  //             totalQuestionsWithBuffer: Math.floor(
  //                 createAiAssessmentDto.totalNumberOfQuestions * 2.25,
  //             ),
  //             startDatetime: createAiAssessmentDto.startDatetime,
  //             endDatetime: createAiAssessmentDto.endDatetime,
  //           };

  //           const [aiRow] = await tx
  //           .insert(aiAssessment)
  //           .values(payload)
  //           .returning();

  //           const enrolledStudents = await tx
  //           .select({
  //               studentId: zuvyBatchEnrollments.userId,
  //           })
  //           .from(zuvyBatchEnrollments)
  //           .innerJoin(users, eq(zuvyBatchEnrollments.userId, users.id))
  //           .where(
  //               eq(
  //               zuvyBatchEnrollments.bootcampId,
  //               createAiAssessmentDto.bootcampId,
  //               ),
  //           );

  //           if (enrolledStudents.length > 0) {
  //           const studentAssessments = enrolledStudents.map((student) => ({
  //               studentId: Number(student.studentId),
  //               aiAssessmentId: aiRow.id,
  //               status: 0,
  //           }));
  //           await tx.insert(studentAssessment).values(studentAssessments);
  //           }

  //           return {
  //           inserted: aiRow,
  //           enrolledStudentsCount: enrolledStudents.length,
  //           };
  //       },
  //       );

  //       await this.generate(userId, {
  //       aiAssessmentId: inserted.id,
  //       bootcampId: inserted.bootcampId,
  //       });

  //       return {
  //       message:
  //           'AI Assessment created successfully and assigned to all enrolled students',
  //       data: inserted,
  //       totalAssignedStudents: enrolledStudentsCount,
  //       };
  //   } catch (error) {
  //       this.logger.error(
  //       'Error creating AI assessment:',
  //       error instanceof Error ? error.message : String(error),
  //       );
  //       throw new BadRequestException(
  //       'Failed to create AI assessment: ' + error.message,
  //       );
  //   }
  // }

  async create(
    userId: number,
    dto: CreateAiAssessmentDto,
    orgId: number | null,
  ) {
    const { inserted, enrolledStudentsCount, wasUpdated } =
      await this.db.transaction(async (tx) => {
        // A chapter has one assessment. Reusing POST for an existing chapter
        // updates that assessment instead of creating another row (and another
        // set of student-assessment assignments).
        const [existingAssessment] = await tx
          .select()
          .from(aiAssessment)
          // Only an assessment this flow made: one made by the redesigned
          // wizard for the same chapter must not be written over.
          .where(
            and(eq(aiAssessment.chapterId, dto.chapterId), madeByEarlierFlow()),
          )
          .limit(1);

        // Neither the course named in the body nor the one the chapter's
        // assessment already sits in may be another org's: this would
        // enrol its students, or write over its assessment.
        for (const bootcampId of [
          dto.bootcampId,
          existingAssessment?.bootcampId,
        ]) {
          if (
            bootcampId != null &&
            !(await this.bootcampInOrg(tx, bootcampId, orgId))
          ) {
            throw new ForbiddenException(
              'That course belongs to another organization.',
            );
          }
        }

        const assessmentValues = {
          bootcampId: dto.bootcampId,
          chapterId: dto.chapterId,
          moduleId: dto.moduleId ?? null,
          title: dto.title,
          objective: dto.objective,
          description: dto.description ?? null,
          audience: dto.audience ?? null,
          chapterIds: dto.chapterIds ?? [],
          poolTopics: dto.poolTopics ?? [],
          expectedOutcomes: dto.expectedOutcomes ?? null,
          totalNumberOfQuestions: dto.totalNumberOfQuestions,
          totalQuestionsWithBuffer: Math.floor(
            dto.totalNumberOfQuestions * 2.25,
          ),
          updatedAt: new Date().toISOString(),
        };

        if (existingAssessment) {
          if (
            this.hasSameAssessmentValues(existingAssessment, assessmentValues)
          ) {
            throw new ConflictException(
              'An identical AI assessment already exists for this chapter',
            );
          }

          const [updatedAssessment] = await tx
            .update(aiAssessment)
            .set(assessmentValues as any)
            .where(eq(aiAssessment.id, existingAssessment.id))
            .returning();

          return {
            inserted: updatedAssessment,
            enrolledStudentsCount: 0,
            wasUpdated: true,
          };
        }

        const [aiRow] = await tx
          .insert(aiAssessment)
          .values({
            scope: 'bootcamp',
            ...assessmentValues,
          } as any)
          .returning();

        const enrolledStudents = await tx
          .select({ studentId: zuvyBatchEnrollments.userId })
          .from(zuvyBatchEnrollments)
          .innerJoin(users, eq(zuvyBatchEnrollments.userId, users.id))
          .where(eq(zuvyBatchEnrollments.bootcampId, dto.bootcampId));

        if (enrolledStudents.length > 0) {
          await tx.insert(studentAssessment).values(
            enrolledStudents.map((s) => ({
              studentId: Number(s.studentId),
              aiAssessmentId: aiRow.id,
              status: 0,
            })),
          );
        }

        return {
          inserted: aiRow,
          enrolledStudentsCount: enrolledStudents.length,
          wasUpdated: false,
        };
      });

    return {
      message: wasUpdated
        ? 'AI Assessment updated for this chapter'
        : 'AI Assessment created and assigned to all enrolled students',
      data: inserted,
      totalAssignedStudents: enrolledStudentsCount,
    };
  }

  /**
   * Compare only fields that can be changed through the create payload. System
   * fields such as id, status, timestamps, and publication dates are ignored.
   */
  private hasSameAssessmentValues(existing: any, values: any): boolean {
    return (
      existing.bootcampId === values.bootcampId &&
      existing.chapterId === values.chapterId &&
      existing.moduleId === values.moduleId &&
      existing.title === values.title &&
      existing.objective === values.objective &&
      existing.description === values.description &&
      existing.expectedOutcomes === values.expectedOutcomes &&
      existing.totalNumberOfQuestions === values.totalNumberOfQuestions &&
      existing.totalQuestionsWithBuffer === values.totalQuestionsWithBuffer &&
      this.stableJson(existing.audience) === this.stableJson(values.audience) &&
      this.stableJson(existing.chapterIds ?? []) ===
        this.stableJson(values.chapterIds ?? []) &&
      this.stableJson(existing.poolTopics ?? []) ===
        this.stableJson(values.poolTopics ?? [])
    );
  }

  private stableJson(value: unknown): string {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }

    if (Array.isArray(value)) {
      return `[${value.map((item) => this.stableJson(item)).join(',')}]`;
    }

    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${this.stableJson(record[key])}`)
      .join(',')}}`;
  }

  /** Whether the course is one of the org's; any is, for a super admin. */
  private async bootcampInOrg(
    db: Pick<NodePgDatabase, 'select'>,
    bootcampId: number,
    orgId: number | null,
  ) {
    if (orgId === null) return true;
    const [bootcamp] = await db
      .select({ orgId: zuvyBootcampsRO.organizationId })
      .from(zuvyBootcampsRO)
      .where(eq(zuvyBootcampsRO.id, bootcampId))
      .limit(1);
    return bootcamp?.orgId === orgId;
  }

  /** The assessment, if it is one of the earlier flow's and of this org. */
  private async loadAssessmentOrFail(
    aiAssessmentId: number,
    orgId: number | null,
  ) {
    const [assessment] = await this.db
      .select({
        id: aiAssessment.id,
        status: aiAssessment.status,
        bootcampId: aiAssessment.bootcampId,
      })
      .from(aiAssessment)
      .where(
        and(
          eq(aiAssessment.id, aiAssessmentId),
          madeByEarlierFlow(),
          inOrg(orgId),
        ),
      )
      .limit(1);

    if (!assessment) {
      throw new NotFoundException(
        `AI assessment with id=${aiAssessmentId} not found`,
      );
    }
    return assessment;
  }

  private async requireQuestionSets(aiAssessmentId: number) {
    const sets = await this.db
      .select({ id: aiAssessmentQuestionSets.id })
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, aiAssessmentId));

    if (sets.length === 0) {
      throw new BadRequestException(
        'No mapped question sets found. Run map-questions first.',
      );
    }
    return sets;
  }

  /**
   * Resolve a student's current level grade for a given bootcamp.
   * Stub -- queries latest student_level_relation entry. Replace with real logic later.
   */
  private async resolveStudentLevel(
    studentId: number,
    bootcampId: number,
    db: Pick<NodePgDatabase, 'select'> = this.db,
  ): Promise<string | null> {
    const [row] = await db
      .select({ grade: levels.grade })
      .from(studentLevelRelation)
      .innerJoin(levels, eq(levels.id, studentLevelRelation.levelId))
      .where(
        and(
          eq(studentLevelRelation.studentId, studentId),
          eq(studentLevelRelation.bootcampId, bootcampId),
        ),
      )
      .orderBy(desc(studentLevelRelation.assignedAt))
      .limit(1);
    return row?.grade ?? null;
  }

  private async assignQuestionSetsToStudents(
    aiAssessmentId: number,
    bootcampId: number,
    db: Pick<NodePgDatabase, 'select' | 'update'> = this.db,
  ) {
    // A student who has submitted stays on the set they answered. Moved to
    // another by a second publish, most of what they answered was no longer
    // "their" questions, and its explanations were refused.
    const waiting = and(
      eq(studentAssessment.aiAssessmentId, aiAssessmentId),
      ne(studentAssessment.status, 1),
    );

    const sets = await db
      .select({
        id: aiAssessmentQuestionSets.id,
        label: aiAssessmentQuestionSets.label,
        levelCode: aiAssessmentQuestionSets.levelCode,
      })
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, aiAssessmentId));

    if (sets.length === 0) return;

    const isBaseline = sets.length === 1 && sets[0].label === 'BASELINE';

    const students = await db
      .select({
        id: studentAssessment.id,
        studentId: studentAssessment.studentId,
      })
      .from(studentAssessment)
      .where(waiting);

    if (students.length === 0) return;

    if (isBaseline) {
      const setId = sets[0].id;
      await db
        .update(studentAssessment)
        .set({
          questionSetId: setId,
          updatedAt: new Date().toISOString(),
        } as any)
        .where(waiting);
      return;
    }

    const setByLevel = new Map(
      sets
        .filter((s) => s.levelCode)
        .map((s) => [s.levelCode!.toUpperCase(), s.id]),
    );
    const fallbackSetId = setByLevel.get('C') ?? sets[0].id;

    for (const student of students) {
      const grade = await this.resolveStudentLevel(
        student.studentId,
        bootcampId,
        db,
      );
      const normalizedGrade = grade?.toUpperCase() ?? null;
      const assignedSetId =
        (normalizedGrade && setByLevel.get(normalizedGrade)) || fallbackSetId;

      await db
        .update(studentAssessment)
        .set({
          questionSetId: assignedSetId,
          updatedAt: new Date().toISOString(),
        } as any)
        .where(eq(studentAssessment.id, student.id));
    }
  }

  async draftAssessment(aiAssessmentId: number, orgId: number | null) {
    await this.loadAssessmentOrFail(aiAssessmentId, orgId);
    const now = new Date().toISOString();

    await this.db
      .update(aiAssessment)
      .set({
        status: 'draft',
        publishedAt: null,
        startDatetime: null,
        endDatetime: null,
        updatedAt: now,
      } as any)
      .where(eq(aiAssessment.id, aiAssessmentId));

    return { aiAssessmentId, status: 'draft' };
  }

  async scheduleAssessment(
    aiAssessmentId: number,
    orgId: number | null,
    startDatetime: string,
    endDatetime?: string,
  ) {
    const assessment = await this.loadAssessmentOrFail(aiAssessmentId, orgId);
    const sets = await this.requireQuestionSets(aiAssessmentId);
    const now = new Date().toISOString();

    // Together or not at all: assigned afterwards, a failure part-way left
    // the assessment open with half the class on no set.
    await this.db.transaction(async (tx) => {
      await tx
        .update(aiAssessment)
        .set({
          status: 'scheduled',
          startDatetime,
          endDatetime: endDatetime ?? null,
          updatedAt: now,
        } as any)
        .where(eq(aiAssessment.id, aiAssessmentId));

      await this.assignQuestionSetsToStudents(
        aiAssessmentId,
        assessment.bootcampId,
        tx,
      );
    });

    return {
      aiAssessmentId,
      status: 'scheduled',
      startDatetime,
      endDatetime: endDatetime ?? null,
      questionSetCount: sets.length,
    };
  }

  async publishAssessment(
    aiAssessmentId: number,
    orgId: number | null,
    endDatetime?: string,
  ) {
    const assessment = await this.loadAssessmentOrFail(aiAssessmentId, orgId);
    const sets = await this.requireQuestionSets(aiAssessmentId);
    const now = new Date().toISOString();

    await this.db.transaction(async (tx) => {
      await tx
        .update(aiAssessment)
        .set({
          status: 'published',
          publishedAt: now,
          startDatetime: now,
          endDatetime: endDatetime ?? null,
          updatedAt: now,
        } as any)
        .where(eq(aiAssessment.id, aiAssessmentId));

      await tx
        .update(aiAssessmentQuestionSets)
        .set({ status: 'approved', updatedAt: now } as any)
        .where(eq(aiAssessmentQuestionSets.aiAssessmentId, aiAssessmentId));

      await this.assignQuestionSetsToStudents(
        aiAssessmentId,
        assessment.bootcampId,
        tx,
      );
    });

    return {
      aiAssessmentId,
      status: 'published',
      publishedAt: now,
      startDatetime: now,
      endDatetime: endDatetime ?? null,
      questionSetCount: sets.length,
    };
  }
}
