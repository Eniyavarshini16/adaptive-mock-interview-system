import { NextResponse } from "next/server";
import { ensureDbReady, prisma } from "@/lib/db";
import { getEnv, isLiveGeminiConfigured } from "@/lib/env";
import { getAILimiter } from "@/lib/gemini";
import { getQueueStats } from "@/lib/queue";

export async function GET() {
  try {
    await ensureDbReady();
    const env = getEnv();

    const [activeSessions, pendingJobs, failedJobs] = await Promise.all([
      prisma.interviewSession.count({
        where: { status: { in: ["INITIALIZING", "IN_PROGRESS"] } },
      }),
      prisma.asyncJob.count({
        where: { status: { in: ["PENDING", "PROCESSING"] } },
      }),
      prisma.asyncJob.count({
        where: { status: "FAILED" },
      }),
    ]);

    return NextResponse.json({
      status: "ok",
      aiProvider: env.AI_PROVIDER,
      geminiConfigured: isLiveGeminiConfigured(),
      geminiModel: env.GEMINI_MODEL,
      database: env.DATABASE_URL.startsWith("file:") ? "sqlite-wal" : "postgresql",
      sessions: { active: activeSessions },
      jobs: { pendingInDb: pendingJobs, failedInDb: failedJobs },
      queue: getQueueStats(),
      rateLimiter: getAILimiter().getStats(),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json(
      {
        status: "degraded",
        error: err instanceof Error ? err.message : "Health check failed",
      },
      { status: 500 }
    );
  }
}
