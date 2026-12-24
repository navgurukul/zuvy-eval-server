import { RequestMethod } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { StaffGuard } from 'src/auth/staff.guard';
import { DRIZZLE_DB } from 'src/db/constant';
import { VECTOR_STORE } from 'src/vector/constants';
import { AdaptiveAssessmentController } from './adaptive-assessment.controller';
import { AdaptiveAssessmentModule } from './adaptive-assessment.module';
import { AdaptiveStudentController } from './adaptive-student.controller';

/**
 * The module as Nest puts it together, with the database swapped out before
 * anything is built, so no connection is made.
 */

/** "METHOD path" for every route a controller declares. */
function routesOf(controller: { prototype: object }): string[] {
  const base = Reflect.getMetadata('path', controller) as string;
  return Object.getOwnPropertyNames(controller.prototype)
    .map((name) => (controller.prototype as Record<string, unknown>)[name])
    .filter((handler) => Reflect.hasMetadata('method', handler as object))
    .map((handler) => {
      const method = RequestMethod[
        Reflect.getMetadata('method', handler as object)
      ] as string;
      return `${method} /${base}/${Reflect.getMetadata('path', handler as object)}`;
    })
    .sort();
}

const guardsOf = (controller: object) =>
  Reflect.getMetadata('__guards__', controller) as unknown[];

describe('the adaptive assessment module', () => {
  it('builds, with every service given what it asks for', async () => {
    process.env.JWT_SECRET_KEY = 'a-test-key-that-signs-nothing';
    // The model clients refuse to be made without a key, and GitHub's runner
    // has none. Nothing here calls a model.
    process.env.OPENAI_KEY ||= 'wug';
    process.env.GOOGLE_GENAI_API_KEY ||= 'wug';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        AdaptiveAssessmentModule,
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue({})
      // Reached through the explanations it shares with the earlier flow;
      // the real one is a client that calls its server as soon as it is made.
      .overrideProvider(VECTOR_STORE)
      .useValue({})
      .compile();

    expect(moduleRef.get(AdaptiveAssessmentController)).toBeDefined();
    expect(moduleRef.get(AdaptiveStudentController)).toBeDefined();
    await moduleRef.close();
  });

  it('serves the staff routes, to staff only', () => {
    expect(guardsOf(AdaptiveAssessmentController)).toEqual([
      JwtAuthGuard,
      StaffGuard,
    ]);
    expect(routesOf(AdaptiveAssessmentController)).toEqual(
      [
        'GET /adaptive-assessment/modules/:moduleId/eligibility',
        'GET /adaptive-assessment/modules/:moduleId/assessments',
        'GET /adaptive-assessment/modules/:moduleId/graded-chapters',
        'GET /adaptive-assessment/modules/:moduleId/grades',
        'POST /adaptive-assessment/assessments',
        'GET /adaptive-assessment/assessments/:id',
        'PATCH /adaptive-assessment/assessments/:id/details',
        'POST /adaptive-assessment/assessments/:id/distribution/propose',
        'POST /adaptive-assessment/assessments/:id/distribution/check',
        'PUT /adaptive-assessment/assessments/:id/blueprint',
        'POST /adaptive-assessment/assessments/:id/build-pool',
        'GET /adaptive-assessment/assessments/:id/sets',
        'PATCH /adaptive-assessment/assessments/:id/settings',
        'POST /adaptive-assessment/assessments/:id/publish',
        'PATCH /adaptive-assessment/assessments/:id/schedule',
        'POST /adaptive-assessment/assessments/:id/end',
        'DELETE /adaptive-assessment/assessments/:id',
        'GET /adaptive-assessment/assessments/:id/submissions',
        'GET /adaptive-assessment/assessments/:id/submissions/:studentId',
      ].sort(),
    );
  });

  it('serves the student routes to anyone signed in', () => {
    expect(guardsOf(AdaptiveStudentController)).toEqual([JwtAuthGuard]);
    expect(routesOf(AdaptiveStudentController)).toEqual(
      [
        'GET /adaptive-assessment/student/modules/:moduleId/assessment',
        'GET /adaptive-assessment/student/modules/:moduleId/grade',
        'POST /adaptive-assessment/student/assessments/:id/start',
        'PUT /adaptive-assessment/student/assessments/:id/answers/:questionId',
        'POST /adaptive-assessment/student/assessments/:id/violations',
        'POST /adaptive-assessment/student/assessments/:id/submit',
        'GET /adaptive-assessment/student/assessments/:id/result',
        'GET /adaptive-assessment/student/assessments/:id/questions/:questionId/explanation',
      ].sort(),
    );
  });
});
