import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-error";
import { submitStudentAnswer } from "@/lib/interview-service";
import { waitForJobCompletion } from "@/lib/queue";
import { SubmitAnswerRequestSchema } from "@/lib/schemas";

type RouteContext = { params: Promise<{ sessionId: string }> };

/**
 * POST /api/sessions/[sessionId]/answer
 * Persists the student's answer and enqueues async evaluation + adaptive next question generation.
 * Returns 202 Accepted immediately so concurrent students never block on Gemini latency.
 */
export async function POST(req: NextRequest, context: RouteContext) {
  try {
    const { sessionId } = await context.params;
    const body = await req.json();
    const input = SubmitAnswerRequestSchema.parse(body);

    const { answer, job } = await submitStudentAnswer({
      sessionId,
      studentId: input.studentId,
      questionId: input.questionId,
      answer: input.answer,
    });

    const sync = req.nextUrl.searchParams.get("sync") === "true";
    if (sync) {
      const completed = await waitForJobCompletion(job.id);
      if (!completed || completed.status === "FAILED") {
        return NextResponse.json(
          {
            error: completed?.error ?? "Answer evaluation failed",
            jobId: job.id,
            status: completed?.status ?? "FAILED",
          },
          { status: 502 }
        );
      }
      return NextResponse.json({
        answerId: answer.id,
        jobId: completed.id,
        status: completed.status,
        result: completed.resultJson ? JSON.parse(completed.resultJson) : null,
      });
    }

    return NextResponse.json(
      {
        answerId: answer.id,
        sessionId,
        questionId: input.questionId,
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
