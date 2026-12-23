import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-error";
import {
  deleteIsolatedSession,
  getIsolatedSession,
} from "@/lib/interview-service";
import { StudentIdQuerySchema } from "@/lib/schemas";

type RouteContext = { params: Promise<{ sessionId: string }> };

/**
 * GET /api/sessions/[sessionId]?studentId=...
 * Fetches full session state (questions, answers, evaluations, report) with student isolation.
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
    return NextResponse.json({ session });
  } catch (err) {
    return handleApiError(err);
  }
}

/**
 * DELETE /api/sessions/[sessionId]?studentId=...
 * Deletes a student's own interview session.
 */
export async function DELETE(req: NextRequest, context: RouteContext) {
  try {
    const { sessionId } = await context.params;
    const query = StudentIdQuerySchema.parse({
      studentId:
        req.nextUrl.searchParams.get("studentId") ??
        req.headers.get("x-student-id") ??
        "",
    });

    const result = await deleteIsolatedSession(sessionId, query.studentId);
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
