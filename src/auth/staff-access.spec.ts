import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AiAssessmentController } from 'src/ai-assessment/ai-assessment.controller';
import { QuestionExplanationService } from 'src/ai-assessment/question-explanation.service';
import { LevelController } from 'src/level/level.controller';
import { QuestionsEvaluationController } from 'src/questions-by-llm/question-evaluation.controller';
import { QuestionsController } from 'src/questions/questions.controller';
import {
  StorageController,
  isOwnStudentId,
} from 'src/storage/storage.controller';
import { TopicController } from 'src/topic/topic.controller';
import { VectorController } from 'src/vector/vector.controller';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { resolveOrgId, staffOrgOf } from './resolve-org-id';
import { StaffGuard, isStaff, isSuperAdmin, rolesOf } from './staff.guard';

/**
 * Students could call every instructor endpoint, /vector and
 * /storage/audio needed no login at all, and an answer explanation could be
 * fetched mid-test. These pin the access rules. Tokens are shaped as Zuvy
 * signs them: { sub: "123", rolesList: [...], orgId }.
 */

const student = { sub: '501', rolesList: ['student'], orgId: 4 };
const orglessStudent = { sub: '502', rolesList: ['student'], orgId: null };
const instructor = { sub: '9', rolesList: ['instructor'], orgId: 4 };
const superAdmin = { sub: '1', rolesList: ['super_admin'], orgId: null };
// Zuvy signs its emailed "confirm org delete" link with the same secret.
const orgDeleteLink = { orgId: 4, action: 'delete' };

describe('who counts as staff', () => {
  it('admits the roles Zuvy admits to its content APIs', () => {
    for (const role of ['super_admin', 'admin', 'instructor', 'ops']) {
      expect(isStaff({ rolesList: [role] })).toBe(true);
    }
    expect(isStaff({ rolesList: ['student', 'instructor'] })).toBe(true);
    expect(isStaff({ rolesList: [' Instructor '] })).toBe(true);
  });

  it('refuses students, tokens without roles, and other roles', () => {
    expect(isStaff(student)).toBe(false);
    expect(isStaff(orgDeleteLink)).toBe(false);
    expect(isStaff({ rolesList: [] })).toBe(false);
    expect(isStaff({ rolesList: 'admin' })).toBe(false);
    expect(isStaff({ rolesList: ['wug'] })).toBe(false);
    expect(isStaff(undefined)).toBe(false);
    expect(isStaff(null)).toBe(false);
  });

  it('reads `roles` when a token has no rolesList', () => {
    expect(rolesOf({ roles: ['ADMIN'] })).toEqual(['admin']);
    expect(isSuperAdmin({ rolesList: ['super_admin'] })).toBe(true);
    expect(isSuperAdmin(instructor)).toBe(false);
  });

  it('StaffGuard lets staff through and answers everyone else 403', () => {
    const ctx = (user: unknown) =>
      ({
        switchToHttp: () => ({ getRequest: () => ({ user }) }),
      }) as unknown as ExecutionContext;
    const guard = new StaffGuard();

    expect(guard.canActivate(ctx(instructor))).toBe(true);
    expect(() => guard.canActivate(ctx(student))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx(orgDeleteLink))).toThrow(
      ForbiddenException,
    );
    expect(() => guard.canActivate(ctx(undefined))).toThrow(ForbiddenException);
  });
});

describe('resolveOrgId', () => {
  const req = (user: unknown, orgId?: string) =>
    ({ user, query: orgId ? { orgId } : {} }) as never;

  it("uses the token's org, ignoring any ?orgId=", () => {
    expect(resolveOrgId(req(instructor))).toBe(4);
    expect(resolveOrgId(req(instructor, '77'))).toBe(4);
  });

  it('lets a super admin choose the org', () => {
    expect(resolveOrgId(req(superAdmin, '77'))).toBe(77);
  });

  it('refuses ?orgId= from anyone else whose token has no org', () => {
    expect(() => resolveOrgId(req(orglessStudent, '77'))).toThrow(
      ForbiddenException,
    );
  });

  it('still asks for an org when there is none at all', () => {
    expect(() => resolveOrgId(req(superAdmin))).toThrow(BadRequestException);
    expect(() => resolveOrgId(req(orglessStudent))).toThrow(
      BadRequestException,
    );
  });
});

describe('which routes are staff-only', () => {
  type Ctor = { prototype: object };
  const guardsOn = (target: object): unknown[] =>
    Reflect.getMetadata(GUARDS_METADATA, target) ?? [];
  const handler = (ctor: Ctor, method: string) =>
    (ctor.prototype as Record<string, object>)[method];
  const staffOnly = (ctor: Ctor, method: string) =>
    guardsOn(ctor).includes(StaffGuard) ||
    guardsOn(handler(ctor, method)).includes(StaffGuard);
  const loggedIn = (ctor: Ctor, method: string) =>
    guardsOn(ctor).includes(JwtAuthGuard) ||
    guardsOn(handler(ctor, method)).includes(JwtAuthGuard);

  it('keeps students out of authoring, preview and publishing', () => {
    for (const method of [
      'create',
      'getQuestionSetsForInstructor',
      'draftAssessment',
      'scheduleAssessment',
      'publishAssessment',
      'mapQuestionsFromBody',
      'mapQuestions',
      'createQdrantIndexes',
    ]) {
      expect([method, staffOnly(AiAssessmentController, method)]).toEqual([
        method,
        true,
      ]);
    }
  });

  it('leaves every student route open to students', () => {
    for (const method of [
      'takeAssessment',
      'submitScore',
      'findAll',
      'findAllAssessmentOfAStudent',
      'getSubmitScoreResult',
      'getAssessmentTimeStatus',
      'explainQuestion',
      'getStudentQuestions',
      'generateAudio',
    ]) {
      expect([method, staffOnly(AiAssessmentController, method)]).toEqual([
        method,
        false,
      ]);
      expect(loggedIn(AiAssessmentController, method)).toBe(true);
    }
  });

  it('makes every question-bank route staff-only', () => {
    const methods = Object.getOwnPropertyNames(
      QuestionsController.prototype,
    ).filter((m) => m !== 'constructor');
    expect(methods.length).toBeGreaterThanOrEqual(8);
    for (const method of methods) {
      expect([method, staffOnly(QuestionsController, method)]).toEqual([
        method,
        true,
      ]);
    }
  });

  it('makes topic and level edits staff-only, and leaves their reads open', () => {
    for (const method of ['create', 'update', 'addSubtopic', 'remove']) {
      expect(staffOnly(TopicController, method)).toBe(true);
    }
    for (const method of [
      'findAll',
      'findOne',
      'getAllTopicsWithDifficultyLevels',
      'resolveTagsFromChapterIds',
    ]) {
      expect(staffOnly(TopicController, method)).toBe(false);
    }
    for (const method of ['create', 'seed', 'update', 'remove']) {
      expect(staffOnly(LevelController, method)).toBe(true);
    }
    for (const method of ['findAll', 'findOne']) {
      expect(staffOnly(LevelController, method)).toBe(false);
    }
  });

  it('puts /vector behind login and staff, and /storage behind login', () => {
    expect(guardsOn(VectorController)).toEqual([JwtAuthGuard, StaffGuard]);
    expect(guardsOn(StorageController)).toEqual([JwtAuthGuard]);
  });
});

describe('the org a staff route holds its caller to', () => {
  const asking = (user: unknown, query: Record<string, string> = {}) =>
    ({ user, query }) as never;

  it("is the caller's own, whatever org they name", () => {
    expect(staffOrgOf(asking(instructor))).toBe(4);
    expect(staffOrgOf(asking(instructor, { orgId: '9' }))).toBe(4);
  });

  it('is none for a super admin, who may act in any', () => {
    expect(staffOrgOf(asking(superAdmin))).toBeNull();
    expect(staffOrgOf(asking(superAdmin, { orgId: '9' }))).toBeNull();
  });
});

describe('fetching a student audio recording', () => {
  const controller = new StorageController({
    getAudioUrl: (studentId: string, assessmentId: string) => ({
      url: `audio/${studentId}/${assessmentId}`,
    }),
  } as never);

  it('lets a student fetch their own', () => {
    expect(controller.getAudio('501', '7', { user: student })).toEqual({
      url: 'audio/501/7',
    });
  });

  it("refuses a student another student's", () => {
    expect(() => controller.getAudio('777', '7', { user: student })).toThrow(
      ForbiddenException,
    );
  });

  it("lets staff fetch any student's", () => {
    expect(controller.getAudio('777', '7', { user: instructor })).toEqual({
      url: 'audio/777/7',
    });
  });

  it('compares ids as text, so "501" and 501 are the same student', () => {
    expect(isOwnStudentId(501, '501')).toBe(true);
    expect(isOwnStudentId('501', ' 501 ')).toBe(true);
    expect(isOwnStudentId(undefined, '501')).toBe(false);
    expect(isOwnStudentId('', '')).toBe(false);
  });
});

describe("reading a student's evaluation", () => {
  // The student id comes from the path. Nothing compared it with the
  // caller, so any student could read a classmate's answers and feedback.
  const controller = new QuestionsEvaluationController(
    {} as never,
    {
      findOneByStudentId: (studentId: number, aiAssessmentId: number) => ({
        of: `${studentId}/${aiAssessmentId}`,
      }),
    } as never,
  );
  const read = (studentId: string, user: unknown) =>
    controller.findOne(studentId as never, '7' as never, { user } as never);

  it('lets a student read their own', () => {
    expect(read('501', student)).toEqual({ of: '501/7' });
  });

  it("refuses a student another student's", () => {
    expect(() => read('777', student)).toThrow(ForbiddenException);
  });

  it("lets staff read any student's", () => {
    expect(read('777', instructor)).toEqual({ of: '777/7' });
  });
});

describe("making a student's audio feedback", () => {
  // It is stored under the student id sent in the body, so a student could
  // replace a classmate's recording with any words they liked.
  function build() {
    const made = jest.fn(() => Promise.resolve({ audioUrl: 'wug.mp3' }));
    const controller = new AiAssessmentController(
      { generateAudioSummary: made } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const make = (studentId: string, user: unknown) =>
      controller.generateAudio('lorp', 'hi', studentId, '7', { user } as never);
    return { make, made };
  }

  it('lets a student make their own', async () => {
    const { make, made } = build();

    expect(await make('501', student)).toEqual({ audioUrl: 'wug.mp3' });
    expect(made).toHaveBeenCalledWith('lorp', 'hi', '501', '7');
  });

  it("refuses a student another student's, before anything is made", async () => {
    const { make, made } = build();

    await expect(make('777', student)).rejects.toThrow(ForbiddenException);
    expect(made).not.toHaveBeenCalled();
  });

  it("lets staff make any student's", async () => {
    const { make, made } = build();

    await make('777', instructor);
    expect(made).toHaveBeenCalledTimes(1);
  });
});

describe('explaining a question', () => {
  function chain(result: unknown[]) {
    const c: Record<string, unknown> = {};
    for (const step of ['from', 'where', 'limit']) c[step] = () => c;
    c.then = (
      resolve: (v: unknown[]) => unknown,
      reject: (e: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject);
    return c;
  }

  function build(status: number) {
    const answers: unknown[][] = [
      [{ questionSetId: 31, status }],
      [{ questionId: 4202 }],
      [{ explanation: 'Because wug.' }],
    ];
    const llm = { generateCompletion: jest.fn() };
    const service = new QuestionExplanationService(
      llm as never,
      { select: () => chain(answers.shift() ?? []) } as never,
    );
    return { service, llm };
  }

  it('refuses before the student has submitted, so it cannot give away the answer', async () => {
    const { service, llm } = build(0);

    await expect(
      service.getOrCreateQuestionExplanation(501, 7, 4202),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(llm.generateCompletion).not.toHaveBeenCalled();
  });

  it('explains once the student has submitted', async () => {
    const { service } = build(1);

    await expect(
      service.getOrCreateQuestionExplanation(501, 7, 4202),
    ).resolves.toEqual({
      questionId: 4202,
      explanation: 'Because wug.',
      cached: true,
    });
  });
});

describe('what a refusal carries', () => {
  const bodyOf = (act: () => unknown) => {
    try {
      act();
    } catch (error) {
      return (
        error as { getResponse(): Record<string, unknown> }
      ).getResponse();
    }
    throw new Error('expected a refusal');
  };
  const ctx = (user: unknown) =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as never;

  it('is the message it always was, with a code beside it', () => {
    expect(
      bodyOf(() =>
        new StaffGuard().canActivate(ctx({ sub: '9', rolesList: ['student'] })),
      ),
    ).toEqual({
      statusCode: 403,
      code: 'STAFF_ONLY',
      message: 'This action is only for instructors and admins.',
      error: 'Forbidden',
    });
  });

  it('names the missing org the way the redesigned routes do', () => {
    const superAdmin = { sub: '1', rolesList: ['super_admin'], orgId: null };

    expect(
      bodyOf(() => resolveOrgId({ user: superAdmin, query: {} } as never)),
    ).toMatchObject({
      statusCode: 400,
      code: 'ORG_CONTEXT_REQUIRED',
      error: 'Bad Request',
    });
  });
});
