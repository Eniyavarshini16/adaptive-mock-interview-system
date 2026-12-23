# Scalable AI-Powered Adaptive Mock Interview System

A backend-first Next.js + TypeScript application that generates personalized technical interview questions using the **Gemini API**, evaluates student answers on **correctness, depth, and relevance**, adapts subsequent question difficulty in real time, stores isolated per-student sessions, and produces a structured final report. Designed to handle **500 concurrent students** cleanly with non-blocking async processing.

A simple frontend demo UI is also included at `/` to walk through the complete interview flow end-to-end.

---

## Architecture Overview

```mermaid
flowchart LR
    Client["500 Concurrent Students / Frontend"] --> API["Next.js App Router API Routes"]
    API -->|"1. Validate input (Zod) & check studentId isolation"| Service["Interview Service"]
    Service -->|"2. Persist state & job (WAL / Transaction)"| DB[("SQLite (WAL)\n(Swap to PostgreSQL for prod)")]
    Service -->|"3. Return 202 Accepted + jobId"| Client
    Service --> Queue["Non-blocking Async Job Queue"]
    Queue --> Limiter["Concurrency Semaphore\n+ Sliding-Window RPM Limiter"]
    Limiter --> Retry["Timeout (Abort) + Exponential Backoff Retry"]
    Retry --> Gemini["Gemini API (@google/genai)\nor Mock Simulator"]
    Gemini --> Validate["Zod Schema Validation"]
    Validate -->|"4. Adaptive Decision + Persist Result"| DB
    Client -->|"5. Poll GET /api/jobs/:jobId"| API
```

### Key Scalability Design Decisions (500 Concurrent Students)

1. **Non-blocking API responses (`202 Accepted` + Async Job Queue):**
   LLM latency (1–6s+) never holds open HTTP request handlers for `POST /api/questions/generate`, `POST /api/sessions`, `POST /api/sessions/:id/answer`, or `POST /api/sessions/:id/report`. Each request persists state immediately, enqueues a DB-backed job, and returns a `jobId` for lightweight polling via `GET /api/jobs/:jobId`. (Optional `?sync=true` is also supported for simple single-call scripts.)
2. **Bounded Concurrency & Rate Limiting (`src/lib/rate-limiter.ts`):**
   A concurrency semaphore (`GEMINI_MAX_CONCURRENCY`) and sliding-window RPM token limiter (`GEMINI_RPM_LIMIT`) protect the Gemini API from burst saturation when 500 students submit answers simultaneously.
3. **Timeouts, Retries & Backoff (`src/lib/gemini.ts`):**
   Every Gemini call enforces a strict timeout (`GEMINI_TIMEOUT_MS`). Transient failures (HTTP 429 rate limits, 5xx errors, timeouts, malformed JSON) are retried with **exponential backoff + random jitter** (`GEMINI_MAX_RETRIES`) to avoid thundering herds.
4. **Strict AI Output Validation (`src/lib/schemas.ts`):**
   Every Gemini response uses `responseMimeType: "application/json"` and is parsed and validated strictly with Zod schemas (including score bounds `0–10` and safe JSON extraction if markdown fences appear).
5. **Efficient Database Access & Portability (`prisma/schema.prisma`):**
   - Zero-setup SQLite configured automatically in **WAL mode** (`journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 5000`) for concurrent reads/writes across machines.
   - Strategic indexes on `(studentId, createdAt)`, `(sessionId, orderIndex)`, `(status, createdAt)`, plus unique constraints (`@@unique([sessionId, orderIndex])`, `Answer.questionId @unique`) to prevent duplicate answers or question ordering races.
   - **Production scaling path:** Switch `provider = "postgresql"` in `prisma/schema.prisma` and point `DATABASE_URL` to a pooled Postgres instance (e.g., Supabase/Neon + PgBouncer). Replace the in-process queue in `src/lib/queue.ts` with BullMQ/Redis or Upstash QStash when scaling across multiple server instances.
6. **Per-Student Session Isolation:**
   Every session read, answer submission, report fetch, and deletion verifies `session.studentId === requestStudentId`, returning `403 Forbidden` on mismatch. Background job failures are isolated per job so one student's timeout or error never affects any other student.

---

## Quick Start (Works Easily on Any Machine)

No Docker, Postgres, or Redis setup is required.

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment variables
Copy `.env.example` to `.env`:
- **Windows (PowerShell):** `Copy-Item .env.example .env`
- **macOS / Linux:** `cp .env.example .env`

Edit `.env` and add your Gemini API key:
```env
DATABASE_URL="file:./dev.db"
GEMINI_API_KEY="your_real_gemini_api_key"
GEMINI_MODEL="gemini-3.5-flash-lite"
AI_PROVIDER="gemini"
```
*(Tip: Set `AI_PROVIDER="mock"` when running the 500-concurrent load test so you don't hit API quota limits.)*

### 3. Initialize the database
```bash
npm run db:setup
```
This generates the Prisma Client and creates `prisma/dev.db`.

### 4. Start the app
```bash
npm run dev
```
Open **http://localhost:3000** for the simple interview demo UI.

---

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `file:./dev.db` | SQLite path (or PostgreSQL URL in production) |
| `GEMINI_API_KEY` | — | Google AI Studio API key (server-side only) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model identifier |
| `AI_PROVIDER` | `gemini` | `gemini` (live AI) or `mock` (deterministic simulator for load testing) |
| `GEMINI_MAX_CONCURRENCY` | `10` | Max concurrent in-flight Gemini requests |
| `GEMINI_RPM_LIMIT` | `60` | Sliding-window max requests per minute to Gemini |
| `GEMINI_TIMEOUT_MS` | `45000` | Per-request timeout in milliseconds |
| `GEMINI_MAX_RETRIES` | `1` | Max retry attempts with exponential backoff |
| `QUEUE_MAX_SIZE` | `2000` | Backpressure cap returning `503 Retry-After` when full |
| `DEFAULT_MAX_QUESTIONS` | `5` | Default question count per interview session |

---

## REST API Reference

All AI-heavy endpoints return **`202 Accepted`** with `{ jobId, status, pollUrl }` by default. Append `?sync=true` to wait inline for the result.

### 1. Health & Observability
`GET /api/health`
Returns database mode, Gemini configuration status, active sessions, in-memory queue depth, and rate limiter stats.

### 2. Generate Standalone Questions (Requirement 1)
`POST /api/questions/generate`
```json
{
  "skills": ["Node.js", "TypeScript", "Databases"],
  "targetRole": "Backend Software Engineer",
  "difficulty": "medium",
  "count": 3
}
```
Returns `202` with `jobId`. Poll `GET /api/jobs/:jobId`.

### 3. Start an Interview Session (Requirement 4)
`POST /api/sessions`
```json
{
  "studentId": "student-101",
  "targetRole": "Backend Software Engineer",
  "skills": ["Node.js", "Databases", "System Design"],
  "difficulty": "medium",
  "maxQuestions": 5
}
```
Creates an isolated session, enqueues generation of Question 1, and returns `202` with `sessionId` and `jobId`.

### 4. List Student Sessions
`GET /api/sessions?studentId=student-101`

### 5. Get Session State (Isolated)
`GET /api/sessions/:sessionId?studentId=student-101`
Returns full history of questions, answers, evaluations, difficulty transitions, and the final report. Returns `403` if `studentId` does not own the session.

### 6. Submit Answer, Evaluate & Adapt (Requirements 2 & 3)
`POST /api/sessions/:sessionId/answer`
```json
{
  "studentId": "student-101",
  "questionId": "<question-id>",
  "answer": "Your technical explanation..."
}
```
Returns `202` with `answerId` and `jobId`. The background worker:
1. Evaluates correctness, depth, and relevance (weighted `overallScore = 0.45*correctness + 0.35*depth + 0.20*relevance`).
2. Runs the deterministic adaptive engine (`src/lib/adaptive.ts`).
3. Generates the next adapted question (or, on the final question, generates and persists the Final Report and marks the session `COMPLETED`).

### 7. Final Report (Requirement 5)
- `GET /api/sessions/:sessionId/report?studentId=student-101` — Retrieve generated report.
- `POST /api/sessions/:sessionId/report` with `{ "studentId": "student-101" }` — Trigger async report generation (e.g., to end an interview early).

### 8. Poll Async Job Status
`GET /api/jobs/:jobId?studentId=student-101`
Returns `PENDING | PROCESSING | COMPLETED | FAILED` with `result` or `error` details.

### 9. Delete Session
`DELETE /api/sessions/:sessionId?studentId=student-101`

---

## Adaptive Interview Logic (`src/lib/adaptive.ts`)

Adaptation decisions are computed deterministically on the server from verified evaluation scores so behavior is predictable, auditable, and unit-testable:

| Previous Answer Score | Action | Difficulty Change | Next Focus |
| --- | --- | --- | --- |
| `>= 8.0` | `deepen` | `+1` (capped at `expert`) | Deeper internals, edge cases, trade-offs, scale |
| `>= 7.5` twice in a row | `deepen` | `+1` (capped at `expert`) | Slightly more complex applied scenario |
| `5.5 – 7.9` | `reinforce` | `0` (hold) | Targets weakest dimension (correctness / depth / relevance) |
| `< 5.5` | `simplify` | `-1` (floored at `easy`) | Simpler follow-up on same skill covering missing concepts |

Skill rotation prioritizes untested skills from the student's list, then revisits the lowest-scoring skill.

---

## Prompt Engineering (`src/lib/prompts.ts`)

Four structured system + user prompts power the workflow:
1. **Question Generation:** Tailors difficulty strictly (`easy` → `expert`), avoids trivia, requests 2–5 `expectedTopics` for grounded evaluation later.
2. **Answer Evaluation:** Anchored 0–10 rubric for `correctness`, `depth`, and `relevance`. Explicitly instructs the model to treat the student's answer as untrusted candidate text (basic prompt-injection defense).
3. **Adaptive Next Question:** Injects the deterministic adaptive policy decision, previous question/answer excerpt, missing concepts, and previously asked questions to prevent repeats.
4. **Final Report:** Grounds the narrative summary, strengths, weak areas, and study suggestions in the full transcript while keeping numerical scores and difficulty progression computed strictly on the server.

---

## Tests, Sample Interview & 500-Concurrent Load Simulation

### Run Unit Tests
Tests adaptive difficulty transitions, boundary clamping, skill selection, weighted scoring, Zod AI output validation, and rate limiter concurrency limits:
```bash
npm test
```

### Generate Sample Interview Report
Saves a full adaptive interview transcript, evaluations, and final report to [`samples/sample-interview.md`](./samples/sample-interview.md) (uses live Gemini when `GEMINI_API_KEY` is configured, or mock mode otherwise):
```bash
npm run sample-interview
```

### Run 500-Concurrent Students Load Test
Start the server in mock mode so you can safely simulate 500 simultaneous students without hitting Gemini API free-tier quota limits:
```bash
# Terminal 1 (PowerShell)
$env:AI_PROVIDER="mock"; npm run build; npm run start

# Terminal 2
npm run load-test
```
*(macOS/Linux: `AI_PROVIDER=mock npm run build && AI_PROVIDER=mock npm run start`)*

The script spawns 500 concurrent students (0–3s arrival jitter, ~1s polling interval) who start sessions (`202`), poll async jobs, submit alternating strong/weak answers, complete their interviews with final reports, reports p50/p95/p99 API response latencies, and verifies cross-student session isolation (`403 Forbidden`).

#### Verified Local Benchmark (`AI_PROVIDER=mock`, SQLite WAL, Next.js production build)
```text
Total Students:       500
Succeeded:            500
Failed:               0
Total Wall Time:      25.84s (1,500 async jobs + 500 final reports)
POST /sessions (202): p50=1462.4ms | p95=1735.1ms | p99=1764.7ms
POST /answer   (202): p50=310.6ms  | p95=1417.4ms | p99=1623.3ms
Session Isolation:    PASS (403 Forbidden verified)
Server Errors:        0
```

---

- `POST /sessions` and `POST /api/sessions/:id/answer` serialize SQLite writes through a lightweight in-process mutex (`runDbWrite` in `src/lib/db.ts`) while allowing concurrent WAL readers (`connection_limit=10`), eliminating `SQLITE_BUSY`/`P1008` timeouts under bursts. On PostgreSQL, `runDbWrite` is a zero-overhead pass-through.
- An in-memory job status cache (`src/lib/queue.ts`) serves `GET /api/jobs/:jobId` polls in O(1) RAM with DB fallback on cache miss/restart.

## Project Structure

```
├── prisma/schema.prisma              # Database models, indexes & unique constraints
├── src/
│   ├── app/
│   │   ├── page.tsx                  # Simple bonus frontend interview flow
│   │   └── api/                      # Non-blocking Next.js Route Handlers
│   ├── lib/
│   │   ├── adaptive.ts               # Pure deterministic adaptive engine
│   │   ├── db.ts                     # Prisma singleton + SQLite WAL setup
│   │   ├── env.ts                    # Validated runtime config
│   │   ├── gemini.ts                 # Gemini SDK client + retry/timeout + mock mode
│   │   ├── interview-service.ts      # Session isolation, transactions & job handlers
│   │   ├── prompts.ts                # Engineered prompts for all 4 AI tasks
│   │   ├── queue.ts                  # Non-blocking DB-backed async job queue
│   │   ├── rate-limiter.ts           # Concurrency semaphore + sliding-window RPM limiter
│   │   └── schemas.ts                # Zod schemas for API & AI outputs
│   └── types/interview.ts            # Shared TypeScript interfaces
├── tests/adaptive.test.ts            # Unit tests
├── scripts/
│   ├── load-test.ts                  # 500-concurrent students simulator
│   └── run-sample-interview.ts       # Sample interview markdown generator
└── samples/sample-interview.md       # Example adaptive interview & final report
```
