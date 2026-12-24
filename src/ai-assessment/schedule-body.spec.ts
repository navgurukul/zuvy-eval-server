import { HttpException } from '@nestjs/common';
import { AiAssessmentController } from './ai-assessment.controller';

/**
 * The earlier flow's schedule route. No pipe checks its body, so a body with
 * no start used to mark the assessment scheduled with none: shown to no
 * student, ever, while the instructor saw "scheduled".
 */

function build() {
  const crud = {
    scheduleAssessment: jest.fn(() => Promise.resolve({ status: 'scheduled' })),
  };
  const controller = new AiAssessmentController(
    {} as never,
    crud as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { controller, crud };
}

const START = '2027-01-10T04:30:00.000Z';
const INSTRUCTOR = {
  user: { sub: '9', rolesList: ['instructor'], orgId: 4 },
} as never;

describe('scheduling an earlier-flow assessment', () => {
  it('needs a start it can read', async () => {
    for (const body of [{}, { startDatetime: 'soon' }, undefined]) {
      const { controller, crud } = build();

      const error = await controller
        .scheduleAssessment('5', body as never, INSTRUCTOR)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(400);
      expect(crud.scheduleAssessment).not.toHaveBeenCalled();
    }
  });

  it('needs its end, when given one, to come after the start', async () => {
    const { controller, crud } = build();

    const error = await controller
      .scheduleAssessment(
        '5',
        {
          startDatetime: START,
          endDatetime: '2027-01-09T04:30:00.000Z',
        } as never,
        INSTRUCTOR,
      )
      .catch((e: unknown) => e);

    expect((error as HttpException).getStatus()).toBe(400);
    expect(crud.scheduleAssessment).not.toHaveBeenCalled();
  });

  it('goes through with a start, with or without an end', async () => {
    const { controller, crud } = build();

    await controller.scheduleAssessment(
      '5',
      { startDatetime: START } as never,
      INSTRUCTOR,
    );
    await controller.scheduleAssessment(
      '5',
      {
        startDatetime: START,
        endDatetime: '2027-01-12T04:30:00.000Z',
      } as never,
      INSTRUCTOR,
    );

    expect(crud.scheduleAssessment).toHaveBeenCalledTimes(2);
    // With the org of the instructor who asked.
    expect(crud.scheduleAssessment).toHaveBeenCalledWith(
      5,
      4,
      START,
      undefined,
    );
  });
});
