import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-error";
import {
  getIsolatedSession,
  triggerFinalReport,
} from "@/lib/interview-service";
import { StudentIdQuerySchema } from "@/lib/schemas";

type RouteContext = { params: Promise<{ sessionId: string }> };

/**
 * GET /api/sessions/[sessionId]/report?studentId=...
 * Retrieves the final report if already generated.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { sessionId } = await context.params;
    const query = StudentIdQuerySchema.parse({
      studentId:
        req.nextUrl.searchParams.get("studentId") ??
        req.headers.get("x-student-id") ??
        "",
    });

    const session = await getIsolatedSession(sessionId, query.studentId);
    if (!session.report) {
      return NextResponse.json(
        {
          sessionId: session.id,
          status: session.status,
          report: null,
          message:
            "Final report has not been generated yet. Submit all answers or POST to this endpoint.",
        },
        { status: 404 }
      );
    }

    return NextResponse.json({
      sessionId: session.id,
      status: session.status,
      overallScore: session.overallScore,
      report: session.report,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

/**
 * POST /api/sessions/[sessionId]/report
 * Triggers asynchronous final report generation (e.g., to end an interview early or regenerate).
 */
export async function POST(req: NextRequest, context: RouteContext) {
  try {
    const { sessionId } = await context.params;
    const body = await req.json().catch(() => ({}));
    const parsed = StudentIdQuerySchema.parse({
      studentId:
        body?.studentId ??
        req.nextUrl.searchParams.get("studentId") ??
        req.headers.get("x-student-id") ??
        "",
    });

    const { job } = await triggerFinalReport(sessionId, parsed.studentId);
    return NextResponse.json(
      {
        sessionId,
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
