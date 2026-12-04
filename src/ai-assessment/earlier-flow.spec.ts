import { NotFoundException } from '@nestjs/common';
import {
  fakeDb,
  textOf,
  valuesIn,
} from 'src/adaptive-assessment/testing/fake-db';
import { madeByEarlierFlow } from 'src/db/schema/ai-assessment';
import { AiAssessmentCrudService } from './ai-assessment.crud.service';
import { AiAssessmentService } from './ai-assessment.service';

/**
 * The earlier flow and the redesigned wizard keep their assessments in one
 * table. The earlier routes know nothing of time limits, proctoring, soft
 * deletes, or which set a student may be told about, so each of them must
 * pass over an assessment the wizard made. These check that every lookup an
 * earlier route makes carries that condition.
 */

const ONLY_ITS_OWN = '"wizard_step" is null';

function staff(answers: unknown[][]) {
  const { db, log } = fakeDb(answers);
  const service = new AiAssessmentCrudService(
    db as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, log };
}

function students(answers: unknown[][]) {
  const { db, log } = fakeDb(answers);
  const service = new AiAssessmentService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    db as never,
  );
  return { service, log };
}

describe('telling the two flows apart', () => {
  it('is by the wizard step, which only the redesign sets', () => {
    expect(textOf(madeByEarlierFlow())).toContain(ONLY_ITS_OWN);
  });
});

describe('the earlier staff routes', () => {
  it('list only their own assessments, with or without a filter', async () => {
    const all = staff([[]]);
    const filtered = staff([[]]);

    await all.service.findAll(7, 4);
    await filtered.service.findAll(7, 4, 1040, undefined, 896, 'draft');

    expect(textOf(all.log.conditions[0])).toContain(ONLY_ITS_OWN);
    expect(textOf(filtered.log.conditions[0])).toContain(ONLY_ITS_OWN);
    // Of the caller's org, then the filters.
    expect(textOf(all.log.conditions[0])).toContain('"organization_id" =');
    expect(valuesIn(filtered.log.conditions[0])).toEqual([
      4,
      1040,
      896,
      'draft',
    ]);
  });

  it('do not find an assessment of the redesign to draft, schedule or publish', async () => {
    for (const act of [
      (s: AiAssessmentCrudService) => s.draftAssessment(15, 4),
      (s: AiAssessmentCrudService) =>
        s.publishAssessment(15, 4, '2026-12-31T00:00:00Z'),
    ]) {
      // The database, asked for one of its own with that id, has none.
      const { service, log } = staff([[]]);

      await expect(act(service)).rejects.toThrow(NotFoundException);
      expect(textOf(log.conditions[0])).toContain(ONLY_ITS_OWN);
      expect(log.updates).toHaveLength(0);
    }
  });
});

describe('the earlier staff routes and the org of the caller', () => {
  // They found an assessment by its id alone, so an instructor of one org
  // could unpublish another org's assessment, or publish it again.
  const OF_THE_ORG = '"organization_id" =';

  it('find only an assessment of a course of that org', async () => {
    for (const act of [
      (s: AiAssessmentCrudService) => s.draftAssessment(15, 4),
      (s: AiAssessmentCrudService) => s.scheduleAssessment(15, 4, 'soon'),
      (s: AiAssessmentCrudService) => s.publishAssessment(15, 4),
    ]) {
      // Asked for one of that org with the id, the database has none.
      const { service, log } = staff([[]]);

      await expect(act(service)).rejects.toThrow(NotFoundException);
      expect(textOf(log.conditions[0])).toContain(OF_THE_ORG);
      expect(valuesIn(log.conditions[0])).toEqual([15, 4]);
      expect(log.updates).toHaveLength(0);
    }
  });

  it('hold a super admin, who has no org, to none', async () => {
    const { service, log } = staff([[]]);

    await expect(service.draftAssessment(15, null)).rejects.toThrow(
      NotFoundException,
    );
    expect(textOf(log.conditions[0])).not.toContain(OF_THE_ORG);
    expect(valuesIn(log.conditions[0])).toEqual([15]);
  });
});

describe('the earlier student routes', () => {
  it("leave the redesign's assessments out of a student's list", async () => {
    const { service, log } = students([[]]);

    expect(await service.findAllAssessmentOfAStudent(501, 1040)).toEqual([]);
    // Listed here they would carry the id of the student's set.
    expect(textOf(log.conditions[0])).toContain(ONLY_ITS_OWN);
  });

  it("do not hand out the questions of one of the redesign's assessments", async () => {
    const { service, log } = students([[]]);

    await expect(service.getStudentQuestions(501, 15)).rejects.toThrow(
      NotFoundException,
    );
    expect(textOf(log.conditions[0])).toContain(ONLY_ITS_OWN);
  });

  it("do not return the stored result of one of the redesign's assessments", async () => {
    const { service, log } = students([[]]);

    await expect(service.getSubmitScoreResult(501, 15)).rejects.toThrow(
      NotFoundException,
    );
    expect(textOf(log.conditions[0])).toContain(ONLY_ITS_OWN);
  });

  it("do not report the time status of one of the redesign's assessments", async () => {
    const { service, log } = students([[]]);

    await expect(service.getAssessmentTimeStatus(15)).rejects.toThrow(
      NotFoundException,
    );
    expect(textOf(log.conditions[0])).toContain(ONLY_ITS_OWN);
  });
});
