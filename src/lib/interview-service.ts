import { decideNextQuestionStrategy } from "./adaptive";
import { ensureDbReady, prisma, runDbWrite } from "./db";
import { getEnv } from "./env";
import {
  evaluateAnswer,
  generateAdaptiveNextQuestion,
  generateFinalReport,
  generateQuestions,
} from "./gemini";
import { enqueueJob, hasJobHandler, registerJobHandler } from "./queue";
import type {
  DifficultyLevel,
  FinalReport,
  SessionDTO,
  SessionStatus,
} from "@/types/interview";

export class ServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function formatSessionDTO(
  session: {
    id: string;
    studentId: string;
    targetRole: string;
    skillsJson: string;
    initialDifficulty: string;
    currentDifficulty: string;
    maxQuestions: number;
    status: string;
    overallScore: number | null;
    reportJson: string | null;
    createdAt: Date;
    updatedAt: Date;
    completedAt: Date | null;
    questions: Array<{
      id: string;
      orderIndex: number;
      text: string;
      skillFocus: string;
      difficulty: string;
      questionType: string;
      adaptationReason: string | null;
      expectedTopicsJson: string;
      createdAt: Date;
      answer: {
        id: string;
        content: string;
        correctnessScore: number | null;
        depthScore: number | null;
        relevanceScore: number | null;
        overallScore: number | null;
        feedback: string | null;
        strengthsJson: string | null;
        weaknessesJson: string | null;
        nextAction: string | null;
        evaluationStatus: string;
        createdAt: Date;
        evaluatedAt: Date | null;
      } | null;
    }>;
  }
): SessionDTO {
  return {
    id: session.id,
    studentId: session.studentId,
    targetRole: session.targetRole,
    skills: safeParseJson<string[]>(session.skillsJson, []),
    initialDifficulty: session.initialDifficulty as DifficultyLevel,
    currentDifficulty: session.currentDifficulty as DifficultyLevel,
    maxQuestions: session.maxQuestions,
    status: session.status as SessionStatus,
    overallScore: session.overallScore,
    report: safeParseJson<FinalReport | null>(session.reportJson, null),
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
    completedAt: session.completedAt ? session.completedAt.toISOString() : null,
    questions: session.questions.map((q) => ({
      id: q.id,
      orderIndex: q.orderIndex,
      text: q.text,
      skillFocus: q.skillFocus,
      difficulty: q.difficulty as DifficultyLevel,
      questionType: q.questionType,
      adaptationReason: q.adaptationReason,
      expectedTopics: safeParseJson<string[]>(q.expectedTopicsJson, []),
      createdAt: q.createdAt.toISOString(),
      answer: q.answer
        ? {
            id: q.answer.id,
            content: q.answer.content,
            correctnessScore: q.answer.correctnessScore,
            depthScore: q.answer.depthScore,
            relevanceScore: q.answer.relevanceScore,
            overallScore: q.answer.overallScore,
            feedback: q.answer.feedback,
            strengths: safeParseJson<string[]>(q.answer.strengthsJson, []),
            weaknesses: safeParseJson<string[]>(q.answer.weaknessesJson, []),
            nextAction: q.answer.nextAction,
            evaluationStatus: q.answer.evaluationStatus,
            createdAt: q.answer.createdAt.toISOString(),
            evaluatedAt: q.answer.evaluatedAt
              ? q.answer.evaluatedAt.toISOString()
              : null,
          }
        : null,
    })),
  };
}

// ---------- Background Job Handlers ----------

async function handleGenerateStandaloneQuestions(payload: Record<string, unknown>) {
  const skills = payload.skills as string[];
  const targetRole = payload.targetRole as string;
  const difficulty = payload.difficulty as DifficultyLevel;
  const count = payload.count as number;

  const questions = await generateQuestions({
    skills,
    targetRole,
    difficulty,
    count,
  });

  return { targetRole, difficulty, skills, questions };
}

async function handleGenerateInitialQuestion(payload: Record<string, unknown>) {
  const sessionId = payload.sessionId as string;

  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: { questions: true },
  });
  if (!session) {
    throw new Error(`Session ${sessionId} not found`);
  }

  // Idempotency guard: do not recreate Q1 if it already exists
  if (session.questions.length > 0) {
    return { sessionId, questionId: session.questions[0].id, alreadyExisted: true };
  }

  const skills = safeParseJson<string[]>(session.skillsJson, []);

  try {
    const [firstQuestion] = await generateQuestions({
      targetRole: session.targetRole,
      skills,
      difficulty: session.initialDifficulty as DifficultyLevel,
      count: 1,
    });

    const created = await runDbWrite(() =>
      prisma.$transaction(async (tx) => {
        const q = await tx.question.create({
          data: {
            sessionId: session.id,
            orderIndex: 1,
            text: firstQuestion.text,
            skillFocus: firstQuestion.skillFocus,
            difficulty: firstQuestion.difficulty,
            questionType: firstQuestion.questionType,
            adaptationReason: `Opening question calibrated to requested ${session.initialDifficulty} difficulty.`,
            expectedTopicsJson: JSON.stringify(firstQuestion.expectedTopics),
          },
        });

        await tx.interviewSession.update({
          where: { id: session.id },
          data: { status: "IN_PROGRESS" },
        });

        return q;
      })
    );

    return {
      sessionId: session.id,
      question: {
        id: created.id,
        orderIndex: created.orderIndex,
        text: created.text,
        skillFocus: created.skillFocus,
        difficulty: created.difficulty,
        questionType: created.questionType,
        adaptationReason: created.adaptationReason,
      },
    };
  } catch (err) {
    await runDbWrite(() =>
      prisma.interviewSession.update({
        where: { id: session.id },
        data: { status: "FAILED" },
      })
    ).catch(() => undefined);
    throw err;
  }
}

async function buildAndPersistReport(sessionId: string): Promise<FinalReport> {
  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: {
      questions: {
        orderBy: { orderIndex: "asc" },
        include: { answer: true },
      },
    },
  });

  if (!session) {
    throw new Error(`Session ${sessionId} not found`);
  }

  const evaluated = session.questions.filter(
    (q) => q.answer && q.answer.evaluationStatus === "COMPLETED" && q.answer.overallScore !== null
  );

  if (evaluated.length === 0) {
    throw new Error("Cannot generate a final report before any answer is evaluated.");
  }

  const overallScore =
    Math.round(
      (evaluated.reduce((sum, q) => sum + (q.answer?.overallScore ?? 0), 0) /
        evaluated.length) *
        10
    ) / 10;

  const skills = safeParseJson<string[]>(session.skillsJson, []);

  const report = await generateFinalReport({
    targetRole: session.targetRole,
    skills,
    overallScore,
    transcript: evaluated.map((q) => ({
      orderIndex: q.orderIndex,
      skillFocus: q.skillFocus,
      difficulty: q.difficulty as DifficultyLevel,
      question: q.text,
      answer: q.answer?.content ?? "",
      correctness: q.answer?.correctnessScore ?? 0,
      depth: q.answer?.depthScore ?? 0,
      relevance: q.answer?.relevanceScore ?? 0,
      overallScore: q.answer?.overallScore ?? 0,
      feedback: q.answer?.feedback ?? "",
      action: (q.answer?.nextAction ?? "reinforce") as
        | "deepen"
        | "reinforce"
        | "simplify"
        | "complete",
    })),
  });

  await runDbWrite(() =>
    prisma.interviewSession.update({
      where: { id: session.id },
      data: {
        status: "COMPLETED",
        overallScore,
        reportJson: JSON.stringify(report),
        completedAt: session.completedAt ?? new Date(),
      },
    })
  );

  return report;
}

async function handleEvaluateAndAdapt(payload: Record<string, unknown>) {
  const sessionId = payload.sessionId as string;
  const questionId = payload.questionId as string;
  const answerId = payload.answerId as string;

  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: {
      questions: {
        orderBy: { orderIndex: "asc" },
        include: { answer: true },
      },
    },
  });

  if (!session) {
    throw new Error(`Session ${sessionId} not found`);
  }

  const currentQuestion = session.questions.find((q) => q.id === questionId);
  if (!currentQuestion || !currentQuestion.answer || currentQuestion.answer.id !== answerId) {
    throw new Error(`Question ${questionId} or answer ${answerId} not found in session ${sessionId}`);
  }

  const expectedTopics = safeParseJson<string[]>(
    currentQuestion.expectedTopicsJson,
    []
  );
  const skills = safeParseJson<string[]>(session.skillsJson, []);

  // 1. Evaluate the submitted answer
  const evaluation = await evaluateAnswer({
    targetRole: session.targetRole,
    questionText: currentQuestion.text,
    skillFocus: currentQuestion.skillFocus,
    difficulty: currentQuestion.difficulty as DifficultyLevel,
    expectedTopics,
    studentAnswer: currentQuestion.answer.content,
  });

  const isFinalQuestion = currentQuestion.orderIndex >= session.maxQuestions;

  if (isFinalQuestion) {
    await runDbWrite(() =>
      prisma.answer.update({
        where: { id: answerId },
        data: {
          correctnessScore: evaluation.correctness,
          depthScore: evaluation.depth,
          relevanceScore: evaluation.relevance,
          overallScore: evaluation.overallScore,
          feedback: evaluation.feedback,
          strengthsJson: JSON.stringify(evaluation.strengths),
          weaknessesJson: JSON.stringify(evaluation.weaknesses),
          nextAction: "complete",
          evaluationStatus: "COMPLETED",
          evaluatedAt: new Date(),
        },
      })
    );

    const report = await buildAndPersistReport(sessionId);

    return {
      sessionId,
      questionId,
      evaluation,
      sessionCompleted: true,
      nextAction: "complete",
      nextQuestion: null,
      report,
    };
  }

  // 2. Decide adaptive next question deterministically
  const history = session.questions
    .filter((q) => q.id === currentQuestion.id || q.answer?.overallScore != null)
    .map((q) => ({
      skillFocus: q.skillFocus,
      difficulty: q.difficulty as DifficultyLevel,
      overallScore:
        q.id === currentQuestion.id
          ? evaluation.overallScore
          : (q.answer?.overallScore ?? 0),
    }));

  const decision = decideNextQuestionStrategy({
    currentDifficulty: currentQuestion.difficulty as DifficultyLevel,
    skills,
    latestScore: evaluation.overallScore,
    latestEvaluation: evaluation,
    history,
  });

  // 3. Generate adaptive next question via Gemini (or mock)
  const nextQuestionData = await generateAdaptiveNextQuestion({
    targetRole: session.targetRole,
    skills,
    decision,
    previousQuestion: currentQuestion.text,
    previousAnswer: currentQuestion.answer.content,
    previousEvaluation: evaluation,
    askedQuestions: session.questions.map((q) => q.text),
  });

  // 4. Persist evaluation + next question atomically inside a transaction
  const nextOrderIndex = currentQuestion.orderIndex + 1;
  const savedNextQuestion = await runDbWrite(() =>
    prisma.$transaction(async (tx) => {
      await tx.answer.update({
        where: { id: answerId },
        data: {
          correctnessScore: evaluation.correctness,
          depthScore: evaluation.depth,
          relevanceScore: evaluation.relevance,
          overallScore: evaluation.overallScore,
          feedback: evaluation.feedback,
          strengthsJson: JSON.stringify(evaluation.strengths),
          weaknessesJson: JSON.stringify(evaluation.weaknesses),
          nextAction: decision.action,
          evaluationStatus: "COMPLETED",
          evaluatedAt: new Date(),
        },
      });

      // Idempotent check against concurrent retries creating duplicate orderIndex
      const existingNext = await tx.question.findUnique({
        where: {
          sessionId_orderIndex: {
            sessionId: session.id,
            orderIndex: nextOrderIndex,
          },
        },
      });

      const createdNext =
        existingNext ??
        (await tx.question.create({
          data: {
            sessionId: session.id,
            orderIndex: nextOrderIndex,
            text: nextQuestionData.text,
            skillFocus: nextQuestionData.skillFocus,
            difficulty: nextQuestionData.difficulty,
            questionType: nextQuestionData.questionType,
            adaptationReason: nextQuestionData.adaptationReason ?? decision.reason,
            expectedTopicsJson: JSON.stringify(nextQuestionData.expectedTopics),
          },
        }));

      await tx.interviewSession.update({
        where: { id: session.id },
        data: {
          currentDifficulty: decision.nextDifficulty,
          status: "IN_PROGRESS",
        },
      });

      return createdNext;
    })
  );

  return {
    sessionId,
    questionId,
    evaluation,
    sessionCompleted: false,
    nextAction: decision.action,
    adaptiveDecision: decision,
    nextQuestion: {
      id: savedNextQuestion.id,
      orderIndex: savedNextQuestion.orderIndex,
      text: savedNextQuestion.text,
      skillFocus: savedNextQuestion.skillFocus,
      difficulty: savedNextQuestion.difficulty,
      questionType: savedNextQuestion.questionType,
      adaptationReason: savedNextQuestion.adaptationReason,
    },
  };
}

async function handleGenerateReport(payload: Record<string, unknown>) {
  const sessionId = payload.sessionId as string;
  const report = await buildAndPersistReport(sessionId);
  return { sessionId, report };
}

const globalForHandlers = globalThis as unknown as {
  interviewHandlersRegistered: boolean | undefined;
};

export function ensureHandlersRegistered(): void {
  if (
    globalForHandlers.interviewHandlersRegistered &&
    hasJobHandler("GENERATE_STANDALONE_QUESTIONS") &&
    hasJobHandler("GENERATE_INITIAL_QUESTION") &&
    hasJobHandler("EVALUATE_AND_ADAPT") &&
    hasJobHandler("GENERATE_REPORT")
  ) {
    return;
  }
  registerJobHandler("GENERATE_STANDALONE_QUESTIONS", handleGenerateStandaloneQuestions);
  registerJobHandler("GENERATE_INITIAL_QUESTION", handleGenerateInitialQuestion);
  registerJobHandler("EVALUATE_AND_ADAPT", handleEvaluateAndAdapt);
  registerJobHandler("GENERATE_REPORT", handleGenerateReport);
  globalForHandlers.interviewHandlersRegistered = true;
}

// ---------- Public Service Operations ----------

export async function createInterviewSession(input: {
  studentId: string;
  targetRole: string;
  skills: string[];
  difficulty: DifficultyLevel;
  maxQuestions?: number;
}) {
  await ensureDbReady();
  ensureHandlersRegistered();
  const env = getEnv();

  const session = await runDbWrite(() =>
    prisma.interviewSession.create({
      data: {
        studentId: input.studentId,
        targetRole: input.targetRole,
        skillsJson: JSON.stringify(input.skills),
        initialDifficulty: input.difficulty,
        currentDifficulty: input.difficulty,
        maxQuestions: input.maxQuestions ?? env.DEFAULT_MAX_QUESTIONS,
        status: "INITIALIZING",
      },
    })
  );

  const job = await enqueueJob({
    type: "GENERATE_INITIAL_QUESTION",
    sessionId: session.id,
    studentId: session.studentId,
    payload: { sessionId: session.id },
  });

  return { session, job };
}

export async function getIsolatedSession(sessionId: string, studentId: string) {
  await ensureDbReady();

  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: {
      questions: {
        orderBy: { orderIndex: "asc" },
        include: { answer: true },
      },
    },
  });

  if (!session) {
    throw new ServiceError("Interview session not found.", 404, "SESSION_NOT_FOUND");
  }

  // Strict per-student session isolation
  if (session.studentId !== studentId) {
    throw new ServiceError(
      "Access denied: this session belongs to another student.",
      403,
      "SESSION_FORBIDDEN"
    );
  }

  return formatSessionDTO(session);
}

export async function listStudentSessions(studentId: string) {
  await ensureDbReady();
  const sessions = await prisma.interviewSession.findMany({
    where: { studentId },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      studentId: true,
      targetRole: true,
      skillsJson: true,
      initialDifficulty: true,
      currentDifficulty: true,
      maxQuestions: true,
      status: true,
      overallScore: true,
      createdAt: true,
      completedAt: true,
      _count: { select: { questions: true } },
    },
  });

  return sessions.map((s) => ({
    id: s.id,
    studentId: s.studentId,
    targetRole: s.targetRole,
    skills: safeParseJson<string[]>(s.skillsJson, []),
    initialDifficulty: s.initialDifficulty,
    currentDifficulty: s.currentDifficulty,
    maxQuestions: s.maxQuestions,
    questionsAsked: s._count.questions,
    status: s.status,
    overallScore: s.overallScore,
    createdAt: s.createdAt.toISOString(),
    completedAt: s.completedAt ? s.completedAt.toISOString() : null,
  }));
}

export async function submitStudentAnswer(input: {
  sessionId: string;
  studentId: string;
  questionId: string;
  answer: string;
}) {
  await ensureDbReady();
  ensureHandlersRegistered();

  const session = await prisma.interviewSession.findUnique({
    where: { id: input.sessionId },
    include: {
      questions: {
        where: { id: input.questionId },
        include: { answer: true },
      },
    },
  });

  if (!session) {
    throw new ServiceError("Interview session not found.", 404, "SESSION_NOT_FOUND");
  }

  if (session.studentId !== input.studentId) {
    throw new ServiceError(
      "Access denied: cannot submit answers to another student's session.",
      403,
      "SESSION_FORBIDDEN"
    );
  }

  if (session.status === "COMPLETED") {
    throw new ServiceError(
      "This interview session is already completed.",
      409,
      "SESSION_COMPLETED"
    );
  }

  const question = session.questions[0];
  if (!question) {
    throw new ServiceError(
      "Question not found in this interview session.",
      404,
      "QUESTION_NOT_FOUND"
    );
  }

  if (question.answer) {
    throw new ServiceError(
      "An answer has already been submitted for this question.",
      409,
      "ANSWER_ALREADY_SUBMITTED"
    );
  }

  const createdAnswer = await runDbWrite(() =>
    prisma.answer.create({
      data: {
        questionId: question.id,
        studentId: input.studentId,
        content: input.answer,
        evaluationStatus: "PENDING",
      },
    })
  );

  const job = await enqueueJob({
    type: "EVALUATE_AND_ADAPT",
    sessionId: session.id,
    studentId: session.studentId,
    payload: {
      sessionId: session.id,
      questionId: question.id,
      answerId: createdAnswer.id,
    },
  });

  return { answer: createdAnswer, job };
}

export async function triggerFinalReport(sessionId: string, studentId: string) {
  await ensureDbReady();
  ensureHandlersRegistered();

  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    include: {
      questions: { include: { answer: true } },
    },
  });

  if (!session) {
    throw new ServiceError("Interview session not found.", 404, "SESSION_NOT_FOUND");
  }

  if (session.studentId !== studentId) {
    throw new ServiceError(
      "Access denied: this session belongs to another student.",
      403,
      "SESSION_FORBIDDEN"
    );
  }

  const evaluatedCount = session.questions.filter(
    (q) => q.answer && q.answer.evaluationStatus === "COMPLETED"
  ).length;

  if (evaluatedCount === 0) {
    throw new ServiceError(
      "At least one evaluated answer is required before generating a final report.",
      400,
      "NO_EVALUATED_ANSWERS"
    );
  }

  const job = await enqueueJob({
    type: "GENERATE_REPORT",
    sessionId: session.id,
    studentId: session.studentId,
    payload: { sessionId: session.id },
  });

  return { job };
}

export async function deleteIsolatedSession(sessionId: string, studentId: string) {
  await ensureDbReady();
  const session = await prisma.interviewSession.findUnique({
    where: { id: sessionId },
    select: { id: true, studentId: true },
  });

  if (!session) {
    throw new ServiceError("Interview session not found.", 404, "SESSION_NOT_FOUND");
  }
  if (session.studentId !== studentId) {
    throw new ServiceError(
      "Access denied: cannot delete another student's session.",
      403,
      "SESSION_FORBIDDEN"
    );
  }

  await runDbWrite(() =>
    prisma.interviewSession.delete({ where: { id: sessionId } })
  );
  return { deleted: true, sessionId };
}
