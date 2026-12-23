import { z } from "zod";

export const DifficultySchema = z.enum(["easy", "medium", "hard", "expert"]);

export const QuestionTypeSchema = z.enum([
  "conceptual",
  "technical",
  "practical",
  "system-design",
  "follow-up",
]);

// ---------- API Request Validation Schemas ----------

export const GenerateQuestionsRequestSchema = z.object({
  skills: z
    .array(z.string().trim().min(1).max(60))
    .min(1, "Provide at least one skill")
    .max(15),
  targetRole: z.string().trim().min(2).max(100),
  difficulty: DifficultySchema.default("medium"),
  count: z.number().int().min(1).max(10).default(3),
  studentId: z.string().trim().min(1).max(100).optional(),
});

export const CreateSessionRequestSchema = z.object({
  studentId: z.string().trim().min(1, "studentId is required").max(100),
  targetRole: z.string().trim().min(2, "targetRole is required").max(100),
  skills: z
    .array(z.string().trim().min(1).max(60))
    .min(1, "Provide at least one skill")
    .max(15),
  difficulty: DifficultySchema.default("medium"),
  maxQuestions: z.number().int().min(2).max(12).optional(),
});

export const SubmitAnswerRequestSchema = z.object({
  studentId: z.string().trim().min(1, "studentId is required").max(100),
  questionId: z.string().trim().min(1, "questionId is required").max(100),
  answer: z
    .string()
    .trim()
    .min(1, "Answer cannot be empty")
    .max(8000, "Answer exceeds maximum length of 8000 characters"),
});

export const StudentIdQuerySchema = z.object({
  studentId: z.string().trim().min(1, "studentId is required").max(100),
});

// ---------- AI Structured Output Validation Schemas ----------

export const AIQuestionSchema = z.object({
  text: z.string().trim().min(10).max(1500),
  skillFocus: z.string().trim().min(1).max(100),
  difficulty: DifficultySchema,
  questionType: QuestionTypeSchema.default("technical"),
  expectedTopics: z.array(z.string().trim().min(1).max(120)).min(1).max(8),
  adaptationReason: z.string().trim().max(400).optional(),
});

export const AIQuestionListSchema = z.object({
  questions: z.array(AIQuestionSchema).min(1).max(10),
});

export const AIEvaluationSchema = z.object({
  correctness: z.number().min(0).max(10),
  depth: z.number().min(0).max(10),
  relevance: z.number().min(0).max(10),
  feedback: z.string().trim().min(10).max(2000),
  strengths: z.array(z.string().trim().min(1).max(250)).max(6).default([]),
  weaknesses: z.array(z.string().trim().min(1).max(250)).max(6).default([]),
  improvementTips: z.array(z.string().trim().min(1).max(250)).max(6).default([]),
  missingConcepts: z.array(z.string().trim().min(1).max(150)).max(8).default([]),
});

export const AIFinalReportSchema = z.object({
  readinessLevel: z.enum([
    "Needs Foundation",
    "Developing",
    "Interview Ready",
    "Strong Hire Signal",
  ]),
  summary: z.string().trim().min(20).max(2000),
  strengths: z.array(z.string().trim().min(1).max(250)).min(1).max(8),
  weakAreas: z.array(z.string().trim().min(1).max(250)).max(8),
  improvementSuggestions: z.array(z.string().trim().min(1).max(300)).min(1).max(8),
  skillAssessments: z
    .array(
      z.object({
        skill: z.string().trim().min(1).max(100),
        assessment: z.string().trim().min(1).max(300),
      })
    )
    .max(15)
    .default([]),
});

/**
 * Safely extracts JSON from a model response that might occasionally wrap JSON
 * inside markdown code fences despite responseMimeType="application/json".
 */
export function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : trimmed;
  return JSON.parse(candidate);
}
