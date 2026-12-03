// src/ai-assessment/llm-eval-parser.ts
import { z } from 'zod';
import { extractFirstJson } from './mcqParser';

/**
 * Matches the JSON structure the system prompt requests:
 * {
 *   evaluations: [ { id, question, topic, difficulty, options, correctOption, selectedAnswerByStudent, language, status, explanation } ],
 *   recommendations: "...",
 *   summary: "..."
 * }
 */

const OptionSchema = z.object({
  id: z.union([z.string(), z.number()]),
  questionId: z.union([z.string(), z.number()]),
  optionText: z.string(),
  optionNumber: z.number(),
});

const EvaluationItemSchema = z.object({
  id: z.union([z.string(), z.number()]),
  question: z.string(),
  topic: z.string().optional(),
  difficulty: z.string().optional(),
  options: z.array(OptionSchema),
  selectedAnswerByStudent: OptionSchema.nullable(),
  language: z.string().optional(),
  // The model is no longer asked to decide correctness; the service overwrites
  // this from the stored-answer comparison that produced the score. Optional so
  // a response that omits it still parses.
  status: z.enum(['correct', 'incorrect']).optional(),
  explanation: z.string().min(1),
});

export const LlmEvaluationSchema = z.object({
  evaluations: z.array(EvaluationItemSchema),
  recommendations: z.string().optional(),
  summary: z.string().optional(),
});

export type LlmEvaluation = z.infer<typeof LlmEvaluationSchema>;

export function parseLlmEvaluation(raw: string): LlmEvaluation {
  const jsonChunk = extractFirstJson(raw);
  if (!jsonChunk) {
    throw new Error('No JSON object/array found in LLM response.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonChunk);
  } catch (err) {
    throw new Error(
      'Failed to parse JSON from LLM output: ' + (err as Error).message,
    );
  }

  // If the LLM returned an array (older variants), try to wrap it
  let candidate: unknown = parsed;
  if (Array.isArray(parsed)) {
    candidate = { evaluations: parsed };
  }

  const result = LlmEvaluationSchema.safeParse(candidate);
  if (!result.success) {
    throw new Error(
      'Parsed JSON did not match evaluation schema: ' +
        JSON.stringify(result.error.format(), null, 2),
    );
  }

  return result.data;
}
