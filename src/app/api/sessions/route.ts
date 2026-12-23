import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-error";
import {
  createInterviewSession,
  listStudentSessions,
} from "@/lib/interview-service";
import { waitForJobCompletion } from "@/lib/queue";
import {
  CreateSessionRequestSchema,
  StudentIdQuerySchema,
} from "@/lib/schemas";

/**
 * GET /api/sessions?studentId=...
 * Lists interview sessions scoped strictly to the given studentId.
 */
export async function GET(req: NextRequest) {
  try {
    const query = StudentIdQuerySchema.parse({
      studentId: req.nextUrl.searchParams.get("studentId") ?? "",
    });
    const sessions = await listStudentSessions(query.studentId);
    return NextResponse.json({ sessions });
  } catch (err) {
    return handleApiError(err);
  }
}

/**
 * POST /api/sessions
 * Creates a new isolated interview session and enqueues generation of Question 1.
 * Returns 202 Accepted immediately with sessionId + jobId (non-blocking).
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const input = CreateSessionRequestSchema.parse(body);

    const { session, job } = await createInterviewSession(input);

    const sync = req.nextUrl.searchParams.get("sync") === "true";
    if (sync) {
      const completed = await waitForJobCompletion(job.id);
      if (!completed || completed.status === "FAILED") {
        return NextResponse.json(
          {
            sessionId: session.id,
            jobId: job.id,
            status: "FAILED",
            error: completed?.error ?? "Failed to generate opening question",
          },
          { status: 502 }
        );
      }
      return NextResponse.json(
        {
          sessionId: session.id,
          studentId: session.studentId,
          status: "IN_PROGRESS",
          jobId: completed.id,
          result: completed.resultJson ? JSON.parse(completed.resultJson) : null,
        },
        { status: 201 }
      );
    }

    return NextResponse.json(
      {
        sessionId: session.id,
        studentId: session.studentId,
        status: session.status,
        maxQuestions: session.maxQuestions,
        currentDifficulty: session.currentDifficulty,
        jobId: job.id,
        pollUrl: `/api/jobs/${job.id}`,
      },
      { status: 202 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
