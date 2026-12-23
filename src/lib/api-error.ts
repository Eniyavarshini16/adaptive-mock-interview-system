import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { ServiceError } from "@/lib/interview-service";
import { QueueFullError } from "@/lib/queue";

export function handleApiError(err: unknown) {
  if (err instanceof ServiceError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.statusCode }
    );
  }

  if (err instanceof QueueFullError) {
    return NextResponse.json(
      { error: err.message, code: "QUEUE_FULL" },
      { status: 503, headers: { "Retry-After": "3" } }
    );
  }

  if (err instanceof ZodError) {
    return NextResponse.json(
      {
        error: "Invalid request payload",
        code: "VALIDATION_ERROR",
        details: err.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      { status: 400 }
    );
  }

  // Handle Prisma unique constraint conflict gracefully (e.g., duplicate answer race condition)
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  ) {
    return NextResponse.json(
      {
        error: "Duplicate resource conflict. This action has already been processed.",
        code: "CONFLICT",
      },
      { status: 409 }
    );
  }

  const message = err instanceof Error ? err.message : "Internal server error";
  console.error("[API Error]", err);
  return NextResponse.json(
    { error: message, code: "INTERNAL_ERROR" },
    { status: 500 }
  );
}
