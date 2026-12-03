import { AdaptiveAccessService } from './adaptive-access.service';
import { idParam } from './adaptive-assessment.controller';
import {
  ChangeScheduleDto,
  CheckDistributionDto,
  CreateAssessmentDto,
  ProposeDistributionDto,
  PublishDto,
  SettingsDto,
} from './dto/adaptive.dto';
import { SaveAnswerDto } from './dto/attempt.dto';
import { AdaptiveError, MAX_ID, adaptiveValidationPipe } from './errors';
import { withIsoTimes } from './iso-times.interceptor';
import { fakeDb, textOf, valuesIn } from './testing/fake-db';

/**
 * What a request must look like before any service sees it, and what a
 * response looks like on the way out: "a body with a wrong type gets 400
 * with the field named, never a 500", and times are ISO 8601.
 */

const pipe = adaptiveValidationPipe();

/** The refusal a body gets, or null when it is accepted. */
async function refusal(metatype: new () => object, body: unknown) {
  try {
    await pipe.transform(body, { type: 'body', metatype });
    return null;
  } catch (error) {
    if (!(error instanceof AdaptiveError)) throw error;
    const response = error.getResponse() as {
      code: string;
      details: { fields: string[] };
    };
    return { code: response.code, fields: response.details.fields };
  }
}

const SETTINGS = {
  passingPercentage: 60,
  timeLimitMinutes: 45,
  proctoring: { copyPaste: true, tabChange: true, maxViolations: 3 },
};

describe('the settings body', () => {
  it('is accepted when complete', async () => {
    expect(await refusal(SettingsDto, SETTINGS)).toBeNull();
  });

  it('is refused without its proctoring part, by name', async () => {
    // Left out, this used to pass validation and fail further in.
    const { proctoring, ...without } = SETTINGS;
    void proctoring;

    const result = await refusal(SettingsDto, without);

    expect(result?.code).toBe('VALIDATION_FAILED');
    expect(result?.fields.join(' ')).toMatch(/proctoring/);
  });

  it('is refused when the proctoring part is not an object', async () => {
    for (const proctoring of [null, 'on', 3]) {
      expect(
        (await refusal(SettingsDto, { ...SETTINGS, proctoring }))?.code,
      ).toBe('VALIDATION_FAILED');
    }
  });

  it('names a toggle of the wrong type', async () => {
    const result = await refusal(SettingsDto, {
      ...SETTINGS,
      proctoring: { copyPaste: 'yes', tabChange: true },
    });

    expect(result?.fields.join(' ')).toMatch(/proctoring\.copyPaste/);
  });
});

describe('the counts in a distribution table', () => {
  const table = (easy: number) => ({
    distribution: [{ topicId: 1, easy, medium: 4, hard: 2 }],
  });

  it('are accepted up to what a set may hold', async () => {
    expect(await refusal(CheckDistributionDto, table(200))).toBeNull();
  });

  it('are refused above it: a huge count froze the server', async () => {
    // 5e34 is a whole number to JavaScript, so it passed, and the planner
    // then looped for ever sharing out the common questions.
    for (const easy of [201, 5e34]) {
      const result = await refusal(CheckDistributionDto, table(easy));

      expect(result?.code).toBe('VALIDATION_FAILED');
      expect(result?.fields.join(' ')).toMatch(/easy/);
    }
  });
});

describe('ids', () => {
  const DRAFT = {
    moduleId: 896,
    chapterId: 6702,
    title: 'wug',
    objective: 'lorp',
    expectedOutcomes: 'blint',
    questionsPerSet: 20,
  };

  it('too large for the database are refused in a body', async () => {
    expect(await refusal(CreateAssessmentDto, DRAFT)).toBeNull();
    expect(
      (await refusal(CreateAssessmentDto, { ...DRAFT, moduleId: MAX_ID + 1 }))
        ?.fields[0],
    ).toMatch(/^moduleId/);
    expect(
      (await refusal(ProposeDistributionDto, { topicIds: [1, MAX_ID + 1] }))
        ?.code,
    ).toBe('VALIDATION_FAILED');
    expect(
      (await refusal(SaveAnswerDto, { selectedOption: MAX_ID + 1 }))?.code,
    ).toBe('VALIDATION_FAILED');
  });

  it('too large for the database are refused in a path', () => {
    expect(idParam(String(MAX_ID), 'id')).toBe(MAX_ID);
    for (const value of [String(MAX_ID + 1), '0', '-4', '1.5', 'abc', '']) {
      expect(() => idParam(value, 'id')).toThrow(AdaptiveError);
    }
  });
});

describe('times in a request', () => {
  it('are accepted with their zone', async () => {
    for (const startDatetime of [
      '2026-10-10T10:00:00+05:30',
      '2026-10-10T04:30:00Z',
      '2026-10-10T04:30:00.000Z',
    ]) {
      expect(
        await refusal(PublishDto, {
          mode: 'schedule',
          startDatetime,
          endDatetime: '2026-10-14T18:00:00+05:30',
        }),
      ).toBeNull();
    }
  });

  it('are refused without one, because the server would guess it', async () => {
    const result = await refusal(ChangeScheduleDto, {
      startDatetime: '2026-10-10T10:00:00',
      endDatetime: '2026-10-14',
    });

    expect(result?.code).toBe('VALIDATION_FAILED');
    expect(result?.fields).toHaveLength(2);
    expect(result?.fields[0]).toMatch(/startDatetime must carry its time zone/);
  });
});

describe('times in a response', () => {
  it('are rewritten from the database form to ISO 8601, wherever they sit', () => {
    const out = withIsoTimes({
      schedule: {
        startDatetime: '2026-10-10 04:30:00+00',
        endDatetime: '2026-10-14 18:00:00+05:30',
      },
      violations: [{ occurredAt: '2026-10-11 05:01:02.123456+00' }],
      savedAt: null,
    });

    expect(out).toEqual({
      schedule: {
        startDatetime: '2026-10-10T04:30:00.000Z',
        endDatetime: '2026-10-14T12:30:00.000Z',
      },
      violations: [{ occurredAt: '2026-10-11T05:01:02.123Z' }],
      savedAt: null,
    });
  });

  it('leave everything that is not a database time as it was', () => {
    const body = {
      title: 'Quiz of 2026-10-10 04:30',
      already: '2026-10-10T04:30:00.000Z',
      score: 13,
      passed: true,
      options: { '1': '2026-10-10', '2': 'wug' },
    };

    expect(withIsoTimes(body)).toEqual(body);
  });
});

describe('reading an assessment to edit it', () => {
  const assessment = { id: 15, title: 'wug', bootcampId: 1040 };
  // The plain read joins the bootcamp for its org; the locked read reads
  // the assessment alone, then its bootcamp.
  const row = { assessment, orgId: 4 };
  const locked = () => [[assessment], [{ orgId: 4 }]];
  const service = (answers: unknown[][]) => {
    const { db, log } = fakeDb(answers);
    return {
      access: new AdaptiveAccessService(db as never, {} as never),
      db,
      log,
    };
  };

  it('locks the row until the edit ends', async () => {
    const { access, db, log } = service(locked());

    const found = await access.assessmentForEdit(db as never, 15, {
      userId: 7,
      orgId: 4,
    });

    expect(found).toEqual(assessment);
    expect(log.rowLocks).toBe(1);
    expect(valuesIn(log.conditions[0])).toContain(15);
    // Its org is read from its bootcamp, on its own.
    expect(valuesIn(log.conditions[1])).toEqual([1040]);
  });

  it('is written as a lock Postgres accepts', async () => {
    // The stand-in refuses the two forms Postgres refuses: a lock that
    // names a table, and one reaching across an outer join.
    const { db } = fakeDb([[], []]);
    const read = () => (db.select as () => any)().from({});

    expect(() => read().for('update', { of: {} })).toThrow(
      /unqualified relation names/,
    );
    expect(() => read().leftJoin({}, {}).for('update')).toThrow(
      /nullable side of an outer join/,
    );
    expect(() => read().where({}).limit(1).for('update')).not.toThrow();
  });

  it("still refuses another org's assessment, and one that is gone", async () => {
    const other = service(locked());
    const gone = service([[]]);
    const code = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (e: AdaptiveError) => e.code,
      );

    expect(
      await code(
        other.access.assessmentForEdit(other.db as never, 15, {
          userId: 7,
          orgId: 9,
        }),
      ),
    ).toBe('ORG_MISMATCH');
    expect(
      await code(
        gone.access.assessmentForEdit(gone.db as never, 15, {
          userId: 7,
          orgId: 4,
        }),
      ),
    ).toBe('ASSESSMENT_NOT_FOUND');
  });

  it('finds only an assessment the wizard made, locked or not', async () => {
    // One made by the earlier flow has no settings for these routes to
    // work with; to them it does not exist.
    const plain = service([[row]]);
    const forEdit = service(locked());
    const caller = { userId: 7, orgId: 4 };

    await plain.access.assessmentFor(15, caller);
    await forEdit.access.assessmentForEdit(forEdit.db as never, 15, caller);

    expect(textOf(plain.log.conditions[0])).toContain(
      '"wizard_step" is not null',
    );
    expect(textOf(forEdit.log.conditions[0])).toContain(
      '"wizard_step" is not null',
    );
  });

  it('reads without a lock when nothing is being edited', async () => {
    const { access, log } = service([[row]]);

    await access.assessmentFor(15, { userId: 7, orgId: 4 });

    expect(log.rowLocks).toBe(0);
  });
});
