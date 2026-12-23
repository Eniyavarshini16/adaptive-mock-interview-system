"use client";

import { useState, useCallback } from "react";
import type { DifficultyLevel, SessionDTO } from "@/types/interview";

interface JobResponse {
  jobId: string;
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";
  error?: string | null;
  result?: Record<string, unknown> | null;
}

const DIFFICULTY_STYLES: Record<DifficultyLevel, string> = {
  easy: "bg-emerald-50 text-emerald-700 border-emerald-200",
  medium: "bg-sky-50 text-sky-700 border-sky-200",
  hard: "bg-amber-50 text-amber-700 border-amber-200",
  expert: "bg-rose-50 text-rose-700 border-rose-200",
};

const ACTION_LABELS: Record<string, { label: string; style: string }> = {
  deepen: {
    label: "Escalated ↑",
    style: "bg-indigo-50 text-indigo-700 border-indigo-200",
  },
  reinforce: {
    label: "Reinforced →",
    style: "bg-slate-100 text-slate-700 border-slate-200",
  },
  simplify: {
    label: "Simplified ↓",
    style: "bg-amber-50 text-amber-700 border-amber-200",
  },
  complete: {
    label: "Completed ✓",
    style: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
};

export default function HomePage() {
  const [studentId, setStudentId] = useState("student-demo-1");
  const [targetRole, setTargetRole] = useState("Backend Software Engineer");
  const [skillsInput, setSkillsInput] = useState("Node.js, TypeScript, Databases, API Design");
  const [difficulty, setDifficulty] = useState<DifficultyLevel>("medium");
  const [maxQuestions, setMaxQuestions] = useState(4);

  const [session, setSession] = useState<SessionDTO | null>(null);
  const [answerText, setAnswerText] = useState("");
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pollJob = useCallback(
    async (jobId: string, sid: string): Promise<JobResponse> => {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const res = await fetch(
          `/api/jobs/${encodeURIComponent(jobId)}?studentId=${encodeURIComponent(sid)}`
        );
        const data = (await res.json()) as JobResponse;
        if (!res.ok) {
          throw new Error(data.error || `Failed to poll job (${res.status})`);
        }
        if (data.status === "COMPLETED" || data.status === "FAILED") {
          return data;
        }
        await new Promise((r) => setTimeout(r, 1200));
      }
      throw new Error("Timed out waiting for background AI job.");
    },
    []
  );

  const refreshSession = useCallback(async (sessionId: string, sid: string) => {
    const res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}?studentId=${encodeURIComponent(sid)}`
    );
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || "Failed to load session");
    }
    setSession(data.session as SessionDTO);
  }, []);

  async function handleStartSession(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const skills = skillsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (!studentId.trim() || !targetRole.trim() || skills.length === 0) {
      setError("Please fill in student ID, target role, and at least one skill.");
      return;
    }

    try {
      setBusyMessage("Creating session & generating your first question...");
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentId: studentId.trim(),
          targetRole: targetRole.trim(),
          skills,
          difficulty,
          maxQuestions,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Could not start session");
      }

      const job = await pollJob(data.jobId, studentId.trim());
      if (job.status === "FAILED") {
        throw new Error(job.error || "Opening question generation failed.");
      }
      await refreshSession(data.sessionId, studentId.trim());
      setAnswerText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleSubmitAnswer(questionId: string) {
    if (!session || !answerText.trim()) return;
    setError(null);

    try {
      setBusyMessage("Evaluating answer & adapting next question...");
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(session.id)}/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            studentId: session.studentId,
            questionId,
            answer: answerText.trim(),
          }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to submit answer");
      }

      const job = await pollJob(data.jobId, session.studentId);
      if (job.status === "FAILED") {
        throw new Error(job.error || "Answer evaluation failed.");
      }
      await refreshSession(session.id, session.studentId);
      setAnswerText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleGenerateEarlyReport() {
    if (!session) return;
    setError(null);
    try {
      setBusyMessage("Generating final report...");
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(session.id)}/report`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ studentId: session.studentId }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to trigger report generation");
      }
      const job = await pollJob(data.jobId, session.studentId);
      if (job.status === "FAILED") {
        throw new Error(job.error || "Report generation failed");
      }
      await refreshSession(session.id, session.studentId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusyMessage(null);
    }
  }

  const unansweredQuestion = session?.questions.find((q) => !q.answer) ?? null;
  const evaluatedCount =
    session?.questions.filter((q) => q.answer?.evaluationStatus === "COMPLETED").length ?? 0;

  return (
    <main className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Adaptive AI Mock Interview
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Async Gemini-powered interview flow with live evaluation, difficulty adaptation, and final reporting.
          </p>
        </div>
        {session && (
          <button
            type="button"
            onClick={() => {
              setSession(null);
              setAnswerText("");
              setError(null);
            }}
            className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            New Interview
          </button>
        )}
      </header>

      {error && (
        <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {!session ? (
        <form
          onSubmit={handleStartSession}
          className="space-y-5 rounded-xl border border-slate-200 bg-white p-6 shadow-sm"
        >
          <h2 className="text-lg font-semibold text-slate-900">Start a Mock Interview</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-sm">
              <span className="font-medium text-slate-700">Student ID</span>
              <input
                type="text"
                value={studentId}
                onChange={(e) => setStudentId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 focus:border-indigo-500 focus:outline-none"
                required
              />
            </label>
            <label className="block text-sm">
              <span className="font-medium text-slate-700">Target Role</span>
              <input
                type="text"
                value={targetRole}
                onChange={(e) => setTargetRole(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 focus:border-indigo-500 focus:outline-none"
                required
              />
            </label>
          </div>

          <label className="block text-sm">
            <span className="font-medium text-slate-700">Skills (comma-separated)</span>
            <input
              type="text"
              value={skillsInput}
              onChange={(e) => setSkillsInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 focus:border-indigo-500 focus:outline-none"
              required
            />
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-sm">
              <span className="font-medium text-slate-700">Starting Difficulty</span>
              <select
                value={difficulty}
                onChange={(e) => setDifficulty(e.target.value as DifficultyLevel)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                <option value="easy">Easy</option>
                <option value="medium">Medium</option>
                <option value="hard">Hard</option>
                <option value="expert">Expert</option>
              </select>
            </label>
            <label className="block text-sm">
              <span className="font-medium text-slate-700">Number of Questions</span>
              <select
                value={maxQuestions}
                onChange={(e) => setMaxQuestions(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                {[3, 4, 5, 6, 8].map((n) => (
                  <option key={n} value={n}>
                    {n} questions
                  </option>
                ))}
              </select>
            </label>
          </div>

          <button
            type="submit"
            disabled={Boolean(busyMessage)}
            className="inline-flex w-full items-center justify-center rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60 sm:w-auto"
          >
            {busyMessage ?? "Start Interview"}
          </button>
        </form>
      ) : (
        <div className="space-y-6">
          {/* Session Overview Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="space-y-1 text-sm">
              <div className="font-semibold text-slate-900">{session.targetRole}</div>
              <div className="text-slate-600">
                Student: <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">{session.studentId}</code> ·
                Session: <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">{session.id.slice(0, 10)}</code> ·
                Progress: {evaluatedCount}/{session.maxQuestions}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`rounded-full border px-2.5 py-1 text-xs font-medium capitalize ${DIFFICULTY_STYLES[session.currentDifficulty]}`}
              >
                Current: {session.currentDifficulty}
              </span>
              {session.status !== "COMPLETED" && evaluatedCount > 0 && (
                <button
                  type="button"
                  disabled={Boolean(busyMessage)}
                  onClick={handleGenerateEarlyReport}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  End &amp; Report
                </button>
              )}
            </div>
          </div>

          {/* Question & Evaluation History */}
          {session.questions.map((q) => {
            const isCurrent = unansweredQuestion?.id === q.id && session.status !== "COMPLETED";
            const actionMeta = q.answer?.nextAction
              ? ACTION_LABELS[q.answer.nextAction]
              : null;

            return (
              <section
                key={q.id}
                className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
              >
                <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-semibold text-slate-800">
                    Question {q.orderIndex}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 font-medium capitalize ${DIFFICULTY_STYLES[q.difficulty]}`}
                  >
                    {q.difficulty}
                  </span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-700">
                    {q.skillFocus}
                  </span>
                  {actionMeta && (
                    <span className={`rounded-full border px-2 py-0.5 font-medium ${actionMeta.style}`}>
                      {actionMeta.label}
                    </span>
                  )}
                </div>

                {q.adaptationReason && (
                  <p className="mb-2 text-xs italic text-slate-500">
                    Adaptation note: {q.adaptationReason}
                  </p>
                )}

                <p className="text-base font-medium text-slate-900">{q.text}</p>

                {q.answer ? (
                  <div className="mt-4 space-y-3 border-t border-slate-100 pt-4">
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                        Your Answer
                      </div>
                      <p className="mt-1 whitespace-pre-wrap text-sm text-slate-700">
                        {q.answer.content}
                      </p>
                    </div>

                    {q.answer.evaluationStatus === "COMPLETED" && (
                      <div className="rounded-lg bg-slate-50 p-4 text-sm">
                        <div className="flex flex-wrap gap-4 font-medium text-slate-800">
                          <span>Overall: {q.answer.overallScore}/10</span>
                          <span className="text-slate-600">
                            Correctness: {q.answer.correctnessScore}/10
                          </span>
                          <span className="text-slate-600">
                            Depth: {q.answer.depthScore}/10
                          </span>
                          <span className="text-slate-600">
                            Relevance: {q.answer.relevanceScore}/10
                          </span>
                        </div>
                        <p className="mt-2 text-slate-700">{q.answer.feedback}</p>
                      </div>
                    )}
                  </div>
                ) : isCurrent ? (
                  <div className="mt-4 space-y-3">
                    <textarea
                      rows={5}
                      value={answerText}
                      onChange={(e) => setAnswerText(e.target.value)}
                      placeholder="Write your technical answer here..."
                      className="w-full rounded-lg border border-slate-300 p-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={Boolean(busyMessage) || !answerText.trim()}
                      onClick={() => handleSubmitAnswer(q.id)}
                      className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                    >
                      {busyMessage ?? "Submit Answer"}
                    </button>
                  </div>
                ) : null}
              </section>
            );
          })}

          {/* Final Report */}
          {session.report && (
            <section className="space-y-4 rounded-xl border border-emerald-200 bg-white p-6 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-xl font-bold text-slate-900">Final Interview Report</h2>
                  <p className="text-sm text-slate-600">{session.report.readinessLevel}</p>
                </div>
                <div className="rounded-xl bg-emerald-50 px-4 py-2 text-2xl font-bold text-emerald-700">
                  {session.report.overallScore}/10
                </div>
              </div>

              <p className="text-sm text-slate-700">{session.report.summary}</p>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <h3 className="text-sm font-semibold text-emerald-800">Strengths</h3>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-slate-700">
                    {session.report.strengths.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-amber-800">Weak Areas</h3>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-slate-700">
                    {session.report.weakAreas.length > 0 ? (
                      session.report.weakAreas.map((item, idx) => <li key={idx}>{item}</li>)
                    ) : (
                      <li>No major weak areas flagged.</li>
                    )}
                  </ul>
                </div>
              </div>

              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Improvement Suggestions
                </h3>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-slate-700">
                  {session.report.improvementSuggestions.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            </section>
          )}
        </div>
      )}
    </main>
  );
}
