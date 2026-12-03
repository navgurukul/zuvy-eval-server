import {
  ModuleChapter,
  chapterTypeOf,
  codingPercentage,
  collectResults,
  eligibilityOf,
  gradedChaptersOf,
  isGraded,
  quizIdsOf,
  quizPercentage,
} from './module-content.util';

/**
 * The module-side rules of the redesign: which chapters count as graded,
 * whether an adaptive assessment can be created in a module (design page 1),
 * and a student's percentage in a quiz or coding chapter.
 */

const chapter = (over: Partial<ModuleChapter>): ModuleChapter => ({
  chapterId: 1,
  title: 'wug',
  topicId: null,
  order: 1,
  quizIds: [],
  codingQuestionId: null,
  assessment: null,
  ...over,
});

const article = chapter({
  chapterId: 10,
  title: 'Intro to Functions',
  topicId: 2,
});
const quiz = chapter({
  chapterId: 11,
  title: 'Closures Quiz',
  topicId: 4,
  order: 2,
  quizIds: [501, 502],
});
const coding = chapter({
  chapterId: 12,
  title: 'Promises Coding Challenge',
  topicId: 3,
  order: 3,
  codingQuestionId: 77,
});
const assessmentWith = (
  flags: Partial<NonNullable<ModuleChapter['assessment']>>,
  over: Partial<ModuleChapter> = {},
) =>
  chapter({
    chapterId: 13,
    title: 'Module Assessment',
    topicId: 6,
    order: 4,
    assessment: {
      outsourseId: 900,
      hasMcq: false,
      hasCoding: false,
      hasOpenEnded: false,
      ...flags,
    },
    ...over,
  });

describe('quizIdsOf', () => {
  it('reads ids from an array or from a map, once each', () => {
    expect(quizIdsOf([501, 502, 501])).toEqual([501, 502]);
    expect(quizIdsOf({ '0': 501, '1': '502' })).toEqual([501, 502]);
  });

  it('is empty for anything else', () => {
    expect(quizIdsOf(null)).toEqual([]);
    expect(quizIdsOf('wug')).toEqual([]);
    expect(quizIdsOf([null, 'wug', 0, -3, 1.5])).toEqual([]);
  });
});

describe('which chapters are graded', () => {
  it('knows the three chapter types that can be', () => {
    expect(chapterTypeOf(4)).toBe('quiz');
    expect(chapterTypeOf(3)).toBe('coding_problem');
    expect(chapterTypeOf(6)).toBe('assessment');
    expect(chapterTypeOf(2)).toBeNull();
    expect(chapterTypeOf(null)).toBeNull();
  });

  it('counts a quiz with questions and a coding chapter with a problem', () => {
    expect(isGraded(quiz)).toBe(true);
    expect(isGraded(coding)).toBe(true);
  });

  it('does not count an empty quiz, a coding chapter with no problem, or an article', () => {
    expect(isGraded(chapter({ topicId: 4, quizIds: [] }))).toBe(false);
    expect(isGraded(chapter({ topicId: 3, codingQuestionId: null }))).toBe(
      false,
    );
    expect(isGraded(article)).toBe(false);
  });

  it('counts an assessment with an MCQ or a coding problem, not one with only open-ended questions', () => {
    expect(isGraded(assessmentWith({ hasMcq: true }))).toBe(true);
    expect(isGraded(assessmentWith({ hasCoding: true }))).toBe(true);
    expect(isGraded(assessmentWith({ hasOpenEnded: true }))).toBe(false);
    expect(isGraded(chapter({ topicId: 6, assessment: null }))).toBe(false);
  });

  it('lists the graded chapters latest first, by position then id', () => {
    const graded = gradedChaptersOf([
      article,
      quiz,
      coding,
      assessmentWith({ hasMcq: true }),
      chapter({ chapterId: 20, topicId: 4, order: 4, quizIds: [9] }),
    ]);

    expect(graded.map((c) => [c.chapterId, c.type])).toEqual([
      [20, 'quiz'],
      [13, 'assessment'],
      [12, 'coding_problem'],
      [11, 'quiz'],
    ]);
  });
});

describe('eligibilityOf', () => {
  it('refuses a module with no quiz or coding chapter and only an open-ended assessment', () => {
    // Design page 1: "'Module Assessment' only has open-ended questions, so
    // it doesn't count."
    const result = eligibilityOf([
      article,
      assessmentWith({ hasOpenEnded: true }),
    ]);

    expect(result.eligible).toBe(false);
    expect(result.requirements[0]).toEqual({
      key: 'quiz_or_coding_chapter',
      met: false,
      chapters: [],
    });
    expect(result.requirements[1]).toEqual({
      key: 'assessment_with_mcq_or_coding',
      met: false,
      chapters: [
        {
          chapterId: 13,
          title: 'Module Assessment',
          hasMcq: false,
          hasCoding: false,
          onlyOpenEnded: true,
        },
      ],
    });
  });

  it('accepts a module with one quiz chapter', () => {
    const result = eligibilityOf([article, quiz]);

    expect(result.eligible).toBe(true);
    expect(result.requirements[0]).toMatchObject({
      met: true,
      chapters: [{ chapterId: 11, title: 'Closures Quiz', type: 'quiz' }],
    });
    expect(result.requirements[1].met).toBe(false);
  });

  it('accepts a module whose only graded chapter is an assessment with an MCQ', () => {
    const result = eligibilityOf([assessmentWith({ hasMcq: true })]);

    expect(result.eligible).toBe(true);
    expect(result.requirements[0].met).toBe(false);
    expect(result.requirements[1]).toMatchObject({
      met: true,
      chapters: [{ hasMcq: true, onlyOpenEnded: false }],
    });
  });

  it('does not count a quiz chapter that has no questions', () => {
    expect(eligibilityOf([chapter({ topicId: 4, quizIds: [] })]).eligible).toBe(
      false,
    );
    expect(eligibilityOf([]).eligible).toBe(false);
  });
});

describe('quizPercentage', () => {
  // Two questions; variants 9001 and 9002 belong to them.
  const variants = new Map([
    [9001, { quizId: 501, correctOption: 2 }],
    [9002, { quizId: 502, correctOption: 1 }],
    [9099, { quizId: 777, correctOption: 1 }],
  ]);

  it('is correct answers out of every question in the chapter', () => {
    expect(
      quizPercentage(
        [501, 502],
        [
          { id: 1, mcqId: 9001, chosenOption: 2 },
          { id: 2, mcqId: 9002, chosenOption: 3 },
        ],
        variants,
      ),
    ).toBe(50);
  });

  it('counts a question the student skipped as wrong', () => {
    expect(
      quizPercentage(
        [501, 502],
        [{ id: 1, mcqId: 9001, chosenOption: 2 }],
        variants,
      ),
    ).toBe(50);
  });

  it('takes the latest answer when a question was answered twice', () => {
    expect(
      quizPercentage(
        [501, 502],
        [
          { id: 5, mcqId: 9001, chosenOption: 2 },
          { id: 1, mcqId: 9001, chosenOption: 4 },
          { id: 2, mcqId: 9002, chosenOption: 1 },
        ],
        variants,
      ),
    ).toBe(100);
  });

  it('ignores answers to questions no longer in the chapter', () => {
    expect(
      quizPercentage(
        [501, 502],
        [
          { id: 1, mcqId: 9099, chosenOption: 1 },
          { id: 2, mcqId: 9001, chosenOption: 2 },
        ],
        variants,
      ),
    ).toBe(50);
  });

  it('is null when the student has answered nothing', () => {
    expect(quizPercentage([501, 502], [], variants)).toBeNull();
    expect(
      quizPercentage(
        [501, 502],
        [{ id: 1, mcqId: 9001, chosenOption: null }],
        variants,
      ),
    ).toBeNull();
  });

  it('is a real 0 when every answer is wrong', () => {
    expect(
      quizPercentage(
        [501, 502],
        [{ id: 1, mcqId: 9001, chosenOption: 4 }],
        variants,
      ),
    ).toBe(0);
  });
});

describe('collectResults', () => {
  const chapters = gradedChaptersOf([
    quiz,
    coding,
    assessmentWith({ hasMcq: true }),
  ]);
  const variants = [
    { id: 9001, quizId: 501, correctOption: 2 },
    { id: 9002, quizId: 502, correctOption: 1 },
  ];

  it('gives each student their percentage in each chapter they have a result in', () => {
    const results = collectResults(chapters, {
      variants,
      quiz: [
        { id: 1, userId: 501, chapterId: 11, mcqId: 9001, chosenOption: 2 },
        { id: 2, userId: 501, chapterId: 11, mcqId: 9002, chosenOption: 1 },
        { id: 3, userId: 502, chapterId: 11, mcqId: 9001, chosenOption: 4 },
      ],
      coding: [
        { userId: 501, chapterId: 12, status: 'Wrong Answer' },
        { userId: 501, chapterId: 12, status: 'Accepted' },
      ],
      assessment: [
        {
          id: 7,
          userId: 502,
          chapterId: 13,
          percentage: 72.456,
          submitedAt: '2026-10-01 10:00:00',
        },
      ],
    });

    expect([...results.get(501)!]).toEqual([
      [11, 100],
      [12, 100],
    ]);
    expect([...results.get(502)!]).toEqual([
      [11, 0],
      [13, 72.46],
    ]);
  });

  it("takes a student's latest submitted attempt at an assessment", () => {
    const results = collectResults(chapters, {
      variants,
      quiz: [],
      coding: [],
      assessment: [
        {
          id: 7,
          userId: 501,
          chapterId: 13,
          percentage: 40,
          submitedAt: '2026-10-01 10:00:00',
        },
        {
          id: 9,
          userId: 501,
          chapterId: 13,
          percentage: 85,
          submitedAt: '2026-10-05 10:00:00',
        },
        {
          id: 8,
          userId: 501,
          chapterId: 13,
          percentage: 60,
          submitedAt: '2026-10-03 10:00:00',
        },
      ],
    });

    expect(results.get(501)!.get(13)).toBe(85);
  });

  it('leaves out a student with no result, and an attempt Zuvy has not scored', () => {
    const results = collectResults(chapters, {
      variants,
      quiz: [],
      coding: [],
      assessment: [
        {
          id: 7,
          userId: 501,
          chapterId: 13,
          percentage: null,
          submitedAt: '2026-10-01 10:00:00',
        },
      ],
    });

    expect(results.size).toBe(0);
  });

  it('ignores rows for chapters that were not asked about', () => {
    const results = collectResults(chapters, {
      variants,
      quiz: [
        { id: 1, userId: 501, chapterId: 999, mcqId: 9001, chosenOption: 2 },
      ],
      coding: [{ userId: 501, chapterId: 11, status: 'Accepted' }],
      assessment: [],
    });

    expect(results.size).toBe(0);
  });
});

describe('codingPercentage', () => {
  it('is 100 once any submission was accepted', () => {
    expect(codingPercentage(['Wrong Answer', 'Accepted'])).toBe(100);
  });

  it('is 0 when the student submitted and none was accepted', () => {
    expect(codingPercentage(['Wrong Answer', 'Error'])).toBe(0);
  });

  it('is null with no submission', () => {
    expect(codingPercentage([])).toBeNull();
  });
});
