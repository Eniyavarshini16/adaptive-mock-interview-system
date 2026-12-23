import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-error";
import { ensureHandlersRegistered } from "@/lib/interview-service";
import { enqueueJob, waitForJobCompletion } from "@/lib/queue";
import { GenerateQuestionsRequestSchema } from "@/lib/schemas";

/**
 * POST /api/questions/generate
 * Generates tailored interview questions from student skills, target role, and difficulty.
 * Non-blocking by default (returns 202 Accepted + jobId). Pass ?sync=true to wait inline.
 */
export async function POST(req: NextRequest) {
  try {
    ensureHandlersRegistered();
    const body = await req.json();
    const input = GenerateQuestionsRequestSchema.parse(body);

    const job = await enqueueJob({
      type: "GENERATE_STANDALONE_QUESTIONS",
      studentId: input.studentId,
      payload: {
        skills: input.skills,
        targetRole: input.targetRole,
        difficulty: input.difficulty,
        count: input.count,
      },
    });

    const sync = req.nextUrl.searchParams.get("sync") === "true";
    if (sync) {
      const completed = await waitForJobCompletion(job.id);
      if (!completed || completed.status === "FAILED") {
        return NextResponse.json(
          {
            error: completed?.error ?? "Question generation failed",
            jobId: job.id,
            status: completed?.status ?? "FAILED",
          },
          { status: 502 }
        );
      }
      return NextResponse.json({
        jobId: completed.id,
        status: completed.status,
        result: completed.resultJson ? JSON.parse(completed.resultJson) : null,
      });
    }

    return NextResponse.json(
      {
        jobId: job.id,
        status: job.status,
        pollUrl: `/api/jobs/${job.id}`,
      },
      { status: 202 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
