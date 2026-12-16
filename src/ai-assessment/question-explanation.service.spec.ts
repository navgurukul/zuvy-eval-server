import { fakeDb } from 'src/adaptive-assessment/testing/fake-db';
import { QuestionExplanationService } from './question-explanation.service';

/**
 * An explanation is written once per question and kept. What is under test
 * here is what happens when many students ask for the same one at once, as a
 * class does when it submits together at the deadline.
 */

const QUESTION = {
  question: 'What does Promise.resolve(1) return?',
  options: { '1': 'a number', '2': 'a promise', '3': 'undefined', '4': 'null' },
  correctOption: 2,
  language: 'english',
};
const STORED = 'Correct option: 2 - a promise\n\nBecause it wraps the value.';

describe('explaining a question no one has asked about yet', () => {
  it('asks the model once when several students ask at the same moment', async () => {
    // Only the first caller's reads are answered: the cache is empty, the
    // question is found, and after the insert the stored text comes back.
    const { db } = fakeDb([[], [QUESTION], [{ explanation: STORED }]]);
    let calls = 0;
    const llm = {
      generateCompletion: async () => {
        calls += 1;
        // Long enough for the other callers to arrive before it answers.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          text: JSON.stringify({
            statedCorrectOption: 2,
            explanation: 'Because it wraps the value.',
          }),
        };
      },
    };
    const service = new QuestionExplanationService(llm as never, db as never);

    const answers = await Promise.all([
      service.explanationFor(42),
      service.explanationFor(42),
      service.explanationFor(42),
    ]);

    expect(calls).toBe(1);
    expect(answers.map((a) => a.explanation)).toEqual([STORED, STORED, STORED]);
  });

  it('asks again for a later request once the first has finished', async () => {
    // The model's first reply cannot be read, so nothing is kept. A student
    // asking afterwards must get a fresh try, not the first one's result.
    const { db } = fakeDb([[], [QUESTION], [], [QUESTION]]);
    let calls = 0;
    const llm = {
      generateCompletion: async () => {
        calls += 1;
        return { text: 'not an explanation' };
      },
    };
    const service = new QuestionExplanationService(llm as never, db as never);

    const first = await service.explanationFor(42);
    const second = await service.explanationFor(42);

    expect(calls).toBe(2);
    // Both are the fallback, which still names the right option.
    for (const answer of [first, second]) {
      expect(answer.cached).toBe(false);
      expect(answer.explanation).toContain('Correct option: 2 - a promise');
    }
  });
});
