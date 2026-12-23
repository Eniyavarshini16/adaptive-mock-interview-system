import { GoogleGenAI } from "@google/genai";
import { ZodType, type ZodTypeDef } from "zod";
import { computeWeightedScore, deriveReadinessLevel } from "./adaptive";
import { getEnv, isLiveGeminiConfigured } from "./env";
import {
  buildAdaptiveQuestionPrompt,
  buildAnswerEvaluationPrompt,
  buildFinalReportPrompt,
  buildQuestionGenerationPrompt,
} from "./prompts";
import { ConcurrencyAndRateLimiter } from "./rate-limiter";
import {
  AIEvaluationSchema,
  AIFinalReportSchema,
  AIQuestionListSchema,
  AIQuestionSchema,
  extractJsonObject,
} from "./schemas";
import type {
  AdaptiveDecision,
  DifficultyLevel,
  EvaluationResult,
  FinalReport,
  GeneratedQuestion,
} from "@/types/interview";

export class AIServiceError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "TIMEOUT"
      | "RATE_LIMIT"
      | "INVALID_OUTPUT"
      | "CONFIG_ERROR"
      | "UPSTREAM_ERROR",
    public readonly retryable: boolean,
    public readonly causeError?: unknown
  ) {
    super(message);
    this.name = "AIServiceError";
  }
}

// Shared singleton limiter across requests in this server instance
const globalForAI = globalThis as unknown as {
  aiLimiter: ConcurrencyAndRateLimiter | undefined;
  geminiClient: GoogleGenAI | undefined;
};

export function getAILimiter(): ConcurrencyAndRateLimiter {
  if (!globalForAI.aiLimiter) {
    const env = getEnv();
    globalForAI.aiLimiter = new ConcurrencyAndRateLimiter(
      env.GEMINI_MAX_CONCURRENCY,
      env.GEMINI_RPM_LIMIT
    );
  }
  return globalForAI.aiLimiter;
}

function getGeminiClient(): GoogleGenAI {
  if (!globalForAI.geminiClient) {
    const env = getEnv();
    if (!env.GEMINI_API_KEY || env.GEMINI_API_KEY === "your_gemini_api_key_here") {
      throw new AIServiceError(
        "GEMINI_API_KEY is not configured. Add it to .env or set AI_PROVIDER=mock for local simulation.",
        "CONFIG_ERROR",
        false
      );
    }
    globalForAI.geminiClient = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  }
  return globalForAI.geminiClient;
}

function classifyError(err: unknown): AIServiceError {
  if (err instanceof AIServiceError) return err;

  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();

  if (lower.includes("timeout") || lower.includes("aborted")) {
    return new AIServiceError(message, "TIMEOUT", true, err);
  }
  if (
    lower.includes("400") ||
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("404") ||
    lower.includes("invalid_argument") ||
    lower.includes("not_found") ||
    lower.includes("api_key_invalid") ||
    lower.includes("permission_denied")
  ) {
    return new AIServiceError(message, "CONFIG_ERROR", false, err);
  }
  if (
    lower.includes("limit: 0") ||
    lower.includes("quota exceeded") ||
    lower.includes("billing")
  ) {
    // Hard quota exhaustion should fail fast instead of burning retries
    return new AIServiceError(message, "RATE_LIMIT", false, err);
  }
  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("resource_exhausted")
  ) {
    return new AIServiceError(message, "RATE_LIMIT", true, err);
  }
  if (
    lower.includes("500") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("unavailable") ||
    lower.includes("network") ||
    lower.includes("fetch failed")
  ) {
    return new AIServiceError(message, "UPSTREAM_ERROR", true, err);
  }
  if (err instanceof SyntaxError) {
    return new AIServiceError(`Malformed JSON from Gemini: ${message}`, "INVALID_OUTPUT", true, err);
  }
  return new AIServiceError(message, "UPSTREAM_ERROR", false, err);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new AIServiceError(`Gemini request timed out after ${timeoutMs}ms`, "TIMEOUT", true)),
      timeoutMs
    );
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callGeminiStructured<T>(
  systemInstruction: string,
  prompt: string,
  schema: ZodType<T, ZodTypeDef, unknown>
): Promise<T> {
  const env = getEnv();
  const limiter = getAILimiter();
  const client = getGeminiClient();
  const maxAttempts = env.GEMINI_MAX_RETRIES + 1;

  let lastError: AIServiceError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const text = await limiter.run(async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), env.GEMINI_TIMEOUT_MS);
        try {
          const response = await withTimeout(
            client.models.generateContent({
              model: env.GEMINI_MODEL,
              contents: prompt,
              config: {
                systemInstruction,
                responseMimeType: "application/json",
                temperature: 0.4,
                abortSignal: controller.signal,
              },
            }),
            env.GEMINI_TIMEOUT_MS + 500
          );

          const raw = response.text;
          if (!raw || raw.trim().length === 0) {
            throw new AIServiceError(
              "Gemini returned an empty response body.",
              "INVALID_OUTPUT",
              true
            );
          }
          return raw;
        } catch (innerErr) {
          if (controller.signal.aborted) {
            throw new AIServiceError(
              `Gemini request timed out after ${env.GEMINI_TIMEOUT_MS}ms`,
              "TIMEOUT",
              true
            );
          }
          throw innerErr;
        } finally {
          clearTimeout(timer);
        }
      });

      const parsedJson = extractJsonObject(text);
      const validated = schema.safeParse(parsedJson);
      if (!validated.success) {
        throw new AIServiceError(
          `Gemini response failed schema validation: ${validated.error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; ")}`,
          "INVALID_OUTPUT",
          true
        );
      }
      return validated.data;
    } catch (err) {
      const classified = classifyError(err);
      lastError = classified;

      if (!classified.retryable || attempt === maxAttempts) {
        throw classified;
      }

      // Exponential backoff with jitter to prevent thundering herd on retries
      const baseDelay = classified.code === "RATE_LIMIT" ? 800 : 350;
      const delay = Math.min(8000, baseDelay * Math.pow(2, attempt - 1));
      const jitter = Math.floor(Math.random() * 250);
      await sleep(delay + jitter);
    }
  }

  throw (
    lastError ??
    new AIServiceError("Failed to call Gemini after retries.", "UPSTREAM_ERROR", false)
  );
}

// ---------- Deterministic Mock Provider (for 500-student load test & offline tests) ----------

function shouldUseMock(): boolean {
  const env = getEnv();
  return env.AI_PROVIDER === "mock" || (!isLiveGeminiConfigured() && env.AI_PROVIDER !== "gemini");
}

function mockDelay(): Promise<void> {
  // Small simulated latency (15-45ms) so load tests exercise async queuing without taking minutes
  const ms = 15 + Math.floor(Math.random() * 30);
  return sleep(ms);
}

const MOCK_QUESTION_BANK: Record<DifficultyLevel, string[]> = {
  easy: [
    "Explain the core purpose of {skill} and give a simple example of when you would use it in a {role} project.",
    "What are the basic building blocks of {skill}, and what common beginner mistake should you avoid?",
    "Walk through how data flows in a simple feature built with {skill}.",
  ],
  medium: [
    "How would you structure and debug a performance issue in a {role} feature relying on {skill}?",
    "Compare two common approaches when working with {skill} and explain the trade-offs you weigh.",
    "Describe a real-world bug you might encounter with {skill} and how you would isolate and fix it.",
  ],
  hard: [
    "How does {skill} behave under high concurrency, and what patterns prevent race conditions or bottlenecks?",
    "Walk through the internals of {skill} that matter most when scaling a {role} service to 10x traffic.",
    "Design a fault-tolerant retry and error-recovery strategy when integrating {skill} into critical workflows.",
  ],
  expert: [
    "Architect a multi-region, resilient {role} system where {skill} is on the hot path. How do you handle partial failures and backpressure?",
    "Under extreme tail latency (p99 spikes), how would you diagnose, instrument, and re-architect a {skill}-heavy subsystem?",
    "Evaluate consistency, cost, and operational complexity trade-offs when scaling {skill} across distributed nodes.",
  ],
};

function buildMockQuestion(
  skill: string,
  role: string,
  difficulty: DifficultyLevel,
  index = 0,
  adaptationReason?: string
): GeneratedQuestion {
  const templates = MOCK_QUESTION_BANK[difficulty];
  const template = templates[index % templates.length];
  return {
    text: template.replaceAll("{skill}", skill).replaceAll("{role}", role),
    skillFocus: skill,
    difficulty,
    questionType:
      difficulty === "expert"
        ? "system-design"
        : difficulty === "hard"
          ? "technical"
          : difficulty === "easy"
            ? "conceptual"
            : "practical",
    expectedTopics: [
      `${skill} fundamentals`,
      difficulty === "easy" ? "clear example" : "trade-offs",
      difficulty === "hard" || difficulty === "expert" ? "scalability & failure modes" : "practical usage",
    ],
    adaptationReason,
  };
}

function buildMockEvaluation(answer: string, difficulty: DifficultyLevel): EvaluationResult {
  const wordCount = answer.trim().split(/\s+/).filter(Boolean).length;
  const lower = answer.toLowerCase();
  const hasKeywords =
    /trade-?off|scale|index|cache|queue|retry|timeout|acid|latency|complexity|edge case|async|concurrency|transaction|backoff|error|architecture|benchmark/.test(
      lower
    );

  let correctness = 5.0;
  let depth = 4.5;
  let relevance = 6.0;

  if (lower.includes("don't know") || lower.includes("not sure") || wordCount < 6) {
    correctness = 2.0;
    depth = 1.5;
    relevance = 3.0;
  } else if (wordCount >= 35 && hasKeywords) {
    correctness = 8.8;
    depth = 8.5;
    relevance = 9.0;
  } else if (wordCount >= 18) {
    correctness = 6.8;
    depth = hasKeywords ? 7.0 : 5.8;
    relevance = 7.2;
  }

  const overallScore = computeWeightedScore(correctness, depth, relevance);
  const weak = overallScore < 5.5;
  const strong = overallScore >= 8.0;

  return {
    correctness,
    depth,
    relevance,
    overallScore,
    feedback: strong
      ? `Strong ${difficulty}-level answer demonstrating clear reasoning, practical depth, and relevant trade-offs.`
      : weak
        ? `The answer is too brief or misses foundational details for this ${difficulty}-level question. Focus on core definitions and a concrete example first.`
        : `Solid foundation on the core idea, though you can strengthen depth by discussing edge cases, trade-offs, and concrete metrics.`,
    strengths: strong
      ? ["Accurate technical reasoning", "Clear mention of trade-offs or scaling concepts"]
      : weak
        ? ["Direct attempt at answering the prompt"]
        : ["Covers the main concept clearly"],
    weaknesses: strong
      ? ["Could quantify impact with concrete numbers"]
      : weak
        ? ["Missing core concepts and supporting detail", "No practical example provided"]
        : ["Needs deeper discussion of edge cases and production trade-offs"],
    improvementTips: [
      strong
        ? "Add quantitative constraints (latency, throughput, memory) to elevate senior-level answers."
        : "Structure responses as: concept definition, concrete example, trade-off, and failure mode.",
    ],
    missingConcepts: strong
      ? []
      : weak
        ? ["core mechanism", "practical example"]
        : ["edge cases", "failure handling"],
  };
}

// ---------- Public AI Service Methods ----------

export async function generateQuestions(params: {
  targetRole: string;
  skills: string[];
  difficulty: DifficultyLevel;
  count: number;
}): Promise<GeneratedQuestion[]> {
  if (shouldUseMock()) {
    await mockDelay();
    return Array.from({ length: params.count }, (_, idx) => {
      const skill = params.skills[idx % params.skills.length];
      return buildMockQuestion(skill, params.targetRole, params.difficulty, idx);
    });
  }

  const { systemInstruction, prompt } = buildQuestionGenerationPrompt(params);
  const result = await callGeminiStructured(
    systemInstruction,
    prompt,
    AIQuestionListSchema
  );
  return result.questions.slice(0, params.count);
}

export async function evaluateAnswer(params: {
  targetRole: string;
  questionText: string;
  skillFocus: string;
  difficulty: DifficultyLevel;
  expectedTopics: string[];
  studentAnswer: string;
}): Promise<EvaluationResult> {
  if (shouldUseMock()) {
    await mockDelay();
    return buildMockEvaluation(params.studentAnswer, params.difficulty);
  }

  const { systemInstruction, prompt } = buildAnswerEvaluationPrompt(params);
  const result = await callGeminiStructured(
    systemInstruction,
    prompt,
    AIEvaluationSchema
  );

  const overallScore = computeWeightedScore(
    result.correctness,
    result.depth,
    result.relevance
  );

  return {
    ...result,
    correctness: Math.round(result.correctness * 10) / 10,
    depth: Math.round(result.depth * 10) / 10,
    relevance: Math.round(result.relevance * 10) / 10,
    overallScore,
  };
}

export async function generateAdaptiveNextQuestion(params: {
  targetRole: string;
  skills: string[];
  decision: AdaptiveDecision;
  previousQuestion: string;
  previousAnswer: string;
  previousEvaluation: EvaluationResult;
  askedQuestions: string[];
}): Promise<GeneratedQuestion> {
  if (shouldUseMock()) {
    await mockDelay();
    return buildMockQuestion(
      params.decision.targetSkill,
      params.targetRole,
      params.decision.nextDifficulty,
      params.askedQuestions.length,
      params.decision.reason
    );
  }

  const { systemInstruction, prompt } = buildAdaptiveQuestionPrompt(params);
  const result = await callGeminiStructured(
    systemInstruction,
    prompt,
    AIQuestionSchema
  );

  // Enforce adaptive engine's chosen difficulty & skill even if model drifted
  return {
    ...result,
    difficulty: params.decision.nextDifficulty,
    skillFocus: params.decision.targetSkill,
    adaptationReason: result.adaptationReason || params.decision.reason,
  };
}

export async function generateFinalReport(params: {
  targetRole: string;
  skills: string[];
  overallScore: number;
  transcript: Array<{
    orderIndex: number;
    skillFocus: string;
    difficulty: DifficultyLevel;
    question: string;
    answer: string;
    correctness: number;
    depth: number;
    relevance: number;
    overallScore: number;
    feedback: string;
    action: "deepen" | "reinforce" | "simplify" | "complete";
  }>;
}): Promise<FinalReport> {
  // Deterministic aggregations computed server-side (never delegated solely to LLM)
  const skillMap = new Map<string, { sum: number; count: number }>();
  for (const item of params.transcript) {
    const existing = skillMap.get(item.skillFocus) ?? { sum: 0, count: 0 };
    skillMap.set(item.skillFocus, {
      sum: existing.sum + item.overallScore,
      count: existing.count + 1,
    });
  }

  const difficultyProgression = params.transcript.map((item) => ({
    orderIndex: item.orderIndex,
    difficulty: item.difficulty,
    score: item.overallScore,
    action: item.action,
  }));

  if (shouldUseMock()) {
    await mockDelay();
    const skillBreakdown = Array.from(skillMap.entries()).map(([skill, stats]) => {
      const avg = Math.round((stats.sum / stats.count) * 10) / 10;
      return {
        skill,
        averageScore: avg,
        questionsAsked: stats.count,
        assessment:
          avg >= 8
            ? `Strong command of ${skill} with solid trade-off awareness.`
            : avg >= 5.5
              ? `Working knowledge of ${skill}; deepen edge-case and scaling fluency.`
              : `Needs stronger fundamentals and concrete practice in ${skill}.`,
      };
    });

    const readinessLevel = deriveReadinessLevel(params.overallScore);
    return {
      overallScore: params.overallScore,
      readinessLevel,
      summary: `Completed ${params.transcript.length} adaptive questions for ${params.targetRole} with an overall score of ${params.overallScore}/10 (${readinessLevel}). Difficulty dynamically adjusted based on answer quality to accurately map your current level.`,
      strengths:
        skillBreakdown
          .filter((s) => s.averageScore >= 7)
          .map((s) => `Strong performance in ${s.skill} (${s.averageScore}/10)`)
          .slice(0, 4)
          .concat(params.overallScore >= 7 ? ["Consistent technical communication"] : ["Engaged throughout the adaptive session"])
          .slice(0, 4),
      weakAreas: skillBreakdown
        .filter((s) => s.averageScore < 7)
        .map((s) => `${s.skill} (${s.averageScore}/10) — needs deeper practical clarity`),
      improvementSuggestions: [
        "Practice articulating trade-offs, failure modes, and time/space or latency implications for each design decision.",
        "Revisit the lowest-scoring skills above using small hands-on exercises and explain them aloud.",
        "Run another adaptive mock session targeting medium-to-hard questions to track progression.",
      ],
      skillBreakdown,
      difficultyProgression,
    };
  }

  const { systemInstruction, prompt } = buildFinalReportPrompt(params);
  const aiReport = await callGeminiStructured(
    systemInstruction,
    prompt,
    AIFinalReportSchema
  );

  const assessmentMap = new Map(
    aiReport.skillAssessments.map((s) => [s.skill.toLowerCase(), s.assessment])
  );

  const skillBreakdown = Array.from(skillMap.entries()).map(([skill, stats]) => {
    const avg = Math.round((stats.sum / stats.count) * 10) / 10;
    return {
      skill,
      averageScore: avg,
      questionsAsked: stats.count,
      assessment:
        assessmentMap.get(skill.toLowerCase()) ??
        `Scored ${avg}/10 across ${stats.count} question(s).`,
    };
  });

  return {
    overallScore: params.overallScore,
    readinessLevel: aiReport.readinessLevel || deriveReadinessLevel(params.overallScore),
    summary: aiReport.summary,
    strengths: aiReport.strengths,
    weakAreas: aiReport.weakAreas,
    improvementSuggestions: aiReport.improvementSuggestions,
    skillBreakdown,
    difficultyProgression,
  };
}
