import { GoogleGenerativeAI } from '@google/generative-ai';
import { LLMResponse, LLMProvider } from '../interface';

/**
 * Google retires these names. "gemini-pro" went first; in December 2026
 * "gemini-2.5-flash" began to 404 with "no longer available to new users",
 * naming this one as its replacement. Each time the fallback simply stopped
 * working. Overridable with GEMINI_MODEL, so the next retirement is an env
 * change.
 */
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export class GenAIProvider implements LLMProvider {
  private client: GoogleGenerativeAI;
  private readonly modelName: string;

  constructor() {
    this.client = new GoogleGenerativeAI(
      process.env.GOOGLE_GENAI_API_KEY!
    );
    this.modelName = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  }

  async completion(prompt: string): Promise<LLMResponse> {
    const start = Date.now();
    const model = this.client.getGenerativeModel({
      model: this.modelName,
      // Match the primary provider, so failing over does not silently change
      // how deterministic generation is.
      generationConfig: { temperature: 0.3 },
    });
    
    const res = await model.generateContent(prompt);
    const text = res.response.text();
    
    if (!text) {
      throw new Error('Empty response from GenAI');
    }

    return {
      text,
      usage: null,
      latencyMs: Date.now() - start,
    };
  }
}