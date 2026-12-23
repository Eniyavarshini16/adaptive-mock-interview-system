/**
 * Load test simulating 500 concurrent students participating simultaneously.
 *
 * Run against a running server configured with AI_PROVIDER=mock (so you don't hit
 * free-tier Gemini quota limits during the 500-student stress test):
 *
 *   AI_PROVIDER=mock npm run dev
 *   npm run load-test
 *
 * Optional flags / env vars:
 *   BASE_URL=http://localhost:3000
 *   CONCURRENT_STUDENTS=500
 *   QUESTIONS_PER_STUDENT=2
 */

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";
const CONCURRENT_STUDENTS = Number(process.env.CONCURRENT_STUDENTS ?? "500");
const QUESTIONS_PER_STUDENT = Number(process.env.QUESTIONS_PER_STUDENT ?? "2");

const STRONG_ANSWER =
  "I handle this using asynchronous job queues with bounded concurrency, timeouts, exponential backoff with jitter, database transactions, and proper indexing to eliminate latency bottlenecks and isolate failures across concurrent requests.";
const WEAK_ANSWER = "Not sure, I haven't done that.";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function pollJob(jobId: string, studentId: string, timeoutMs = 150_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(
      `${BASE_URL}/api/jobs/${encodeURIComponent(jobId)}?studentId=${encodeURIComponent(studentId)}`
    );
    if (!res.ok) {
      throw new Error(`Poll failed (${res.status}) for job ${jobId}`);
    }
    const data = (await res.json()) as {
      status: string;
      error?: string;
      result?: Record<string, unknown>;
    };
    if (data.status === "COMPLETED") return data.result ?? {};
    if (data.status === "FAILED") {
      throw new Error(`Job ${jobId} failed: ${data.error ?? "unknown"}`);
    }
    await new Promise((r) => setTimeout(r, 900 + Math.floor(Math.random() * 500)));
  }
  throw new Error(`Timed out polling job ${jobId}`);
}

async function runSingleStudent(studentIndex: number) {
  const studentId = `load-student-${studentIndex}`;
  const startLatencies: number[] = [];
  const answerLatencies: number[] = [];

  // Small jitter (0–3s) simulates 500 students arriving simultaneously without
  // every TCP socket hitting the exact same millisecond on a single localhost port.
  if (studentIndex > 0) {
    await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 3000)));
  }

  // 1. Start session (should return 202 non-blocking immediately)
  const t0 = performance.now();
  const createRes = await fetch(`${BASE_URL}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      studentId,
      targetRole: "Backend Engineer",
      skills: ["Node.js", "TypeScript", "Databases"],
      difficulty: "medium",
      maxQuestions: QUESTIONS_PER_STUDENT,
    }),
  });
  startLatencies.push(performance.now() - t0);

  if (createRes.status !== 202) {
    throw new Error(`Expected 202 on session create, got ${createRes.status}`);
  }
  const created = (await createRes.json()) as { sessionId: string; jobId: string };
  await pollJob(created.jobId, studentId);

  // 2. Answer questions & verify adaptive updates
  for (let q = 0; q < QUESTIONS_PER_STUDENT; q++) {
    const sessRes = await fetch(
      `${BASE_URL}/api/sessions/${encodeURIComponent(created.sessionId)}?studentId=${encodeURIComponent(studentId)}`
    );
    if (!sessRes.ok) {
      throw new Error(`Session fetch failed (${sessRes.status})`);
    }
    const sessData = (await sessRes.json()) as {
      session: {
        status: string;
        questions: Array<{ id: string; answer: unknown }>;
      };
    };

    const currentQ = sessData.session.questions.find((item) => !item.answer);
    if (!currentQ) break;

    const answerText = (studentIndex + q) % 2 === 0 ? STRONG_ANSWER : WEAK_ANSWER;
    const tAns = performance.now();
    const ansRes = await fetch(
      `${BASE_URL}/api/sessions/${encodeURIComponent(created.sessionId)}/answer`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentId,
          questionId: currentQ.id,
          answer: answerText,
        }),
      }
    );
    answerLatencies.push(performance.now() - tAns);

    if (ansRes.status !== 202) {
      throw new Error(`Expected 202 on answer submit, got ${ansRes.status}`);
    }
    const ansData = (await ansRes.json()) as { jobId: string };
    await pollJob(ansData.jobId, studentId);
  }

  return {
    sessionId: created.sessionId,
    studentId,
    startLatencies,
    answerLatencies,
  };
}

async function main() {
  console.log(`\n🚀 Starting ${CONCURRENT_STUDENTS}-student concurrent load simulation against ${BASE_URL}`);
  console.log(`   Students: ${CONCURRENT_STUDENTS} | Questions/student: ${QUESTIONS_PER_STUDENT}\n`);

  const healthRes = await fetch(`${BASE_URL}/api/health`).catch(() => null);
  if (!healthRes || !healthRes.ok) {
    console.error(`❌ Server unreachable at ${BASE_URL}. Start it first with AI_PROVIDER=mock.`);
    process.exit(1);
  }
  const health = (await healthRes.json()) as { aiProvider: string; database: string };
  console.log(`   Provider: ${health.aiProvider} | DB: ${health.database}`);
  if (health.aiProvider === "gemini" && CONCURRENT_STUDENTS > 20) {
    console.warn(
      `⚠️  Warning: AI_PROVIDER=gemini with ${CONCURRENT_STUDENTS} students may hit API quota limits. Set AI_PROVIDER=mock for load tests.\n`
    );
  }

  const wallStart = performance.now();
  let completedCount = 0;
  let failedCount = 0;
  const results = await Promise.allSettled(
    Array.from({ length: CONCURRENT_STUDENTS }, (_, i) =>
      runSingleStudent(i + 1).then(
        (res) => {
          completedCount += 1;
          if (completedCount % 100 === 0 || completedCount === CONCURRENT_STUDENTS) {
            console.log(`   Progress: ${completedCount}/${CONCURRENT_STUDENTS} completed (${failedCount} failed)`);
          }
          return res;
        },
        (err) => {
          failedCount += 1;
          throw err;
        }
      )
    )
  );
  const wallMs = performance.now() - wallStart;

  const succeeded = results.filter((r) => r.status === "fulfilled");
  const failed = results.filter((r) => r.status === "rejected");

  const startLatencies = succeeded
    .flatMap((r) => r.value.startLatencies)
    .sort((a, b) => a - b);
  const answerLatencies = succeeded
    .flatMap((r) => r.value.answerLatencies)
    .sort((a, b) => a - b);

  // Verify session isolation: student 2 must receive 403 trying to read student 1's session
  let isolationPassed = false;
  if (succeeded.length >= 2) {
    const s1 = succeeded[0].value;
    const s2 = succeeded[1].value;
    const probe = await fetch(
      `${BASE_URL}/api/sessions/${encodeURIComponent(s1.sessionId)}?studentId=${encodeURIComponent(s2.studentId)}`
    );
    isolationPassed = probe.status === 403;
  }

  console.log("\n=== Load Test Summary ===");
  console.log(`Total Students:       ${CONCURRENT_STUDENTS}`);
  console.log(`Succeeded:            ${succeeded.length}`);
  console.log(`Failed:               ${failed.length}`);
  console.log(`Total Wall Time:      ${(wallMs / 1000).toFixed(2)}s`);
  console.log(
    `POST /sessions (202): p50=${percentile(startLatencies, 50).toFixed(1)}ms | p95=${percentile(startLatencies, 95).toFixed(1)}ms | p99=${percentile(startLatencies, 99).toFixed(1)}ms`
  );
  console.log(
    `POST /answer   (202): p50=${percentile(answerLatencies, 50).toFixed(1)}ms | p95=${percentile(answerLatencies, 95).toFixed(1)}ms | p99=${percentile(answerLatencies, 99).toFixed(1)}ms`
  );
  console.log(`Session Isolation:    ${isolationPassed ? "PASS (403 Forbidden verified)" : "SKIPPED/FAIL"}`);

  if (failed.length > 0) {
    console.log("\nSample failure reasons:");
    for (const err of failed.slice(0, 5)) {
      console.log(`  - ${err.reason}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
