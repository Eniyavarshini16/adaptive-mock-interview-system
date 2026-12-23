import { z } from "zod";

const EnvSchema = z.object({
  DATABASE_URL: z.string().default("file:./dev.db"),
  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  AI_PROVIDER: z.enum(["gemini", "mock"]).default("gemini"),
  GEMINI_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(10),
  GEMINI_RPM_LIMIT: z.coerce.number().int().min(1).max(10000).default(60),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().min(500).max(120000).default(45000),
  GEMINI_MAX_RETRIES: z.coerce.number().int().min(0).max(6).default(1),
  QUEUE_MAX_SIZE: z.coerce.number().int().min(10).max(50000).default(2000),
  DEFAULT_MAX_QUESTIONS: z.coerce.number().int().min(1).max(20).default(5),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function getEnv(): AppEnv {
  return EnvSchema.parse({
    DATABASE_URL: process.env.DATABASE_URL,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    AI_PROVIDER: process.env.AI_PROVIDER,
    GEMINI_MAX_CONCURRENCY: process.env.GEMINI_MAX_CONCURRENCY,
    GEMINI_RPM_LIMIT: process.env.GEMINI_RPM_LIMIT,
    GEMINI_TIMEOUT_MS: process.env.GEMINI_TIMEOUT_MS,
    GEMINI_MAX_RETRIES: process.env.GEMINI_MAX_RETRIES,
    QUEUE_MAX_SIZE: process.env.QUEUE_MAX_SIZE,
    DEFAULT_MAX_QUESTIONS: process.env.DEFAULT_MAX_QUESTIONS,
  });
}

export function isLiveGeminiConfigured(): boolean {
  const env = getEnv();
  return (
    env.AI_PROVIDER === "gemini" &&
    Boolean(env.GEMINI_API_KEY) &&
    env.GEMINI_API_KEY !== "your_gemini_api_key_here"
  );
}
