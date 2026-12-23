import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-error";
import { ensureDbReady, prisma } from "@/lib/db";
import { getCachedJobStatus } from "@/lib/queue";

type RouteContext = { params: Promise<{ jobId: string }> };

/**
 * GET /api/jobs/[jobId]
 * Non-blocking polling endpoint for background AI jobs.
 * Checks the in-memory status cache first (avoiding DB read storms under 500-student polling),
 * falling back to the database on cache miss or after server restart.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { jobId } = await context.params;
    const studentIdFilter =
      req.nextUrl.searchParams.get("studentId") ?? req.headers.get("x-student-id");

    const cached = getCachedJobStatus(jobId);
    if (cached) {
      if (studentIdFilter && cached.studentId && cached.studentId !== studentIdFilter) {
        return NextResponse.json(
          { error: "Access denied: job belongs to another student.", code: "JOB_FORBIDDEN" },
          { status: 403 }
        );
      }

      return NextResponse.json({
        jobId: cached.id,
        type: cached.type,
        status: cached.status,
        sessionId: cached.sessionId,
        attempts: cached.attempts,
        maxAttempts: cached.maxAttempts,
        error: cached.error,
        result: cached.resultJson ? JSON.parse(cached.resultJson) : null,
        createdAt: cached.createdAt,
        startedAt: cached.startedAt,
        completedAt: cached.completedAt,
      });
    }

    await ensureDbReady();
    const job = await prisma.asyncJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return NextResponse.json(
        { error: "Job not found", code: "JOB_NOT_FOUND" },
        { status: 404 }
      );
    }

    if (studentIdFilter && job.studentId && job.studentId !== studentIdFilter) {
      return NextResponse.json(
        { error: "Access denied: job belongs to another student.", code: "JOB_FORBIDDEN" },
        { status: 403 }
      );
    }

    return NextResponse.json({
      jobId: job.id,
      type: job.type,
      status: job.status,
      sessionId: job.sessionId,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      error: job.error,
      result: job.resultJson ? JSON.parse(job.resultJson) : null,
      createdAt: job.createdAt.toISOString(),
      startedAt: job.startedAt ? job.startedAt.toISOString() : null,
      completedAt: job.completedAt ? job.completedAt.toISOString() : null,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
