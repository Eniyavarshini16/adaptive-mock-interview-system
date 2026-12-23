import { ensureDbReady, prisma, runDbWrite } from "./db";
import { getEnv } from "./env";
import type { JobType } from "@/types/interview";

export type JobHandler = (payload: Record<string, unknown>) => Promise<unknown>;

const globalForQueueHandlers = globalThis as unknown as {
  jobHandlers: Map<JobType, JobHandler> | undefined;
};

const handlers =
  globalForQueueHandlers.jobHandlers ??
  (globalForQueueHandlers.jobHandlers = new Map<JobType, JobHandler>());

export function registerJobHandler(type: JobType, handler: JobHandler): void {
  handlers.set(type, handler);
}

export function hasJobHandler(type: JobType): boolean {
  return handlers.has(type);
}

export interface CachedJobSnapshot {
  id: string;
  type: string;
  status: string;
  sessionId: string | null;
  studentId: string | null;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  resultJson: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

interface QueueState {
  pendingIds: string[];
  activeWorkers: number;
  maxWorkers: number;
  totalProcessed: number;
  totalFailed: number;
  draining: boolean;
  statusCache: Map<string, CachedJobSnapshot>;
}

const MAX_CACHE_ENTRIES = 5000;

const globalForQueue = globalThis as unknown as {
  jobQueueState: QueueState | undefined;
};

function getQueueState(): QueueState {
  if (!globalForQueue.jobQueueState) {
    const env = getEnv();
    globalForQueue.jobQueueState = {
      pendingIds: [],
      activeWorkers: 0,
      maxWorkers: Math.max(4, env.GEMINI_MAX_CONCURRENCY * 2),
      totalProcessed: 0,
      totalFailed: 0,
      draining: false,
      statusCache: new Map(),
    };
  }
  return globalForQueue.jobQueueState;
}

function updateJobCache(snapshot: CachedJobSnapshot): void {
  const cache = getQueueState().statusCache;
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(snapshot.id)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(snapshot.id, snapshot);
}

export function getCachedJobStatus(jobId: string): CachedJobSnapshot | null {
  return getQueueState().statusCache.get(jobId) ?? null;
}

export function getQueueStats() {
  const state = getQueueState();
  return {
    queuedInMemory: state.pendingIds.length,
    activeWorkers: state.activeWorkers,
    maxWorkers: state.maxWorkers,
    totalProcessed: state.totalProcessed,
    totalFailed: state.totalFailed,
  };
}

export class QueueFullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueFullError";
  }
}

/**
 * Enqueues a non-blocking background job backed by the database.
 * Returns immediately with the persisted job ID so HTTP handlers return 202 Accepted.
 */
export async function enqueueJob(params: {
  type: JobType;
  payload: Record<string, unknown>;
  sessionId?: string;
  studentId?: string;
  maxAttempts?: number;
}) {
  await ensureDbReady();
  const env = getEnv();
  const state = getQueueState();

  if (state.pendingIds.length >= env.QUEUE_MAX_SIZE) {
    throw new QueueFullError(
      `Job queue is at capacity (${env.QUEUE_MAX_SIZE}). Please retry shortly.`
    );
  }

  const job = await runDbWrite(() =>
    prisma.asyncJob.create({
      data: {
        type: params.type,
        status: "PENDING",
        sessionId: params.sessionId ?? null,
        studentId: params.studentId ?? null,
        payloadJson: JSON.stringify(params.payload),
        // AI retries are handled inside gemini.ts with backoff; avoid multiplying
        // retries at the queue layer (which drains free-tier API quota).
        maxAttempts: params.maxAttempts ?? 1,
      },
    })
  );

  updateJobCache({
    id: job.id,
    type: job.type,
    status: job.status,
    sessionId: job.sessionId,
    studentId: job.studentId,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    error: job.error,
    resultJson: job.resultJson,
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    completedAt: job.completedAt ? job.completedAt.toISOString() : null,
  });

  state.pendingIds.push(job.id);
  // Schedule draining asynchronously so the current API request returns immediately
  setImmediate(() => {
    void drainQueue();
  });

  return job;
}

async function processSingleJob(jobId: string): Promise<void> {
  const state = getQueueState();

  try {
  const job = await prisma.asyncJob.findUnique({ where: { id: jobId } });
    if (!job || job.status === "COMPLETED") return;

    const handler = handlers.get(job.type as JobType);
    if (!handler) {
      throw new Error(`No handler registered for job type "${job.type}"`);
    }

    const updatedAttempt = job.attempts + 1;
    updateJobCache({
      id: job.id,
      type: job.type,
      status: "PROCESSING",
      sessionId: job.sessionId,
      studentId: job.studentId,
      attempts: updatedAttempt,
      maxAttempts: job.maxAttempts,
      error: job.error,
      resultJson: job.resultJson,
      createdAt: job.createdAt.toISOString(),
      startedAt: new Date().toISOString(),
      completedAt: null,
    });

    const payload = JSON.parse(job.payloadJson) as Record<string, unknown>;
    const result = await handler(payload);

    const completedJob = await runDbWrite(() =>
      prisma.asyncJob.update({
        where: { id: jobId },
        data: {
          status: "COMPLETED",
          attempts: updatedAttempt,
          startedAt: new Date(),
          resultJson: JSON.stringify(result),
          error: null,
          completedAt: new Date(),
        },
      })
    );
    updateJobCache({
      id: completedJob.id,
      type: completedJob.type,
      status: completedJob.status,
      sessionId: completedJob.sessionId,
      studentId: completedJob.studentId,
      attempts: completedJob.attempts,
      maxAttempts: completedJob.maxAttempts,
      error: completedJob.error,
      resultJson: completedJob.resultJson,
      createdAt: completedJob.createdAt.toISOString(),
      startedAt: completedJob.startedAt ? completedJob.startedAt.toISOString() : null,
      completedAt: completedJob.completedAt ? completedJob.completedAt.toISOString() : null,
    });
    state.totalProcessed += 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    // Job failure is strictly isolated: other students' jobs keep running unaffected
    const current = await prisma.asyncJob
      .findUnique({ where: { id: jobId }, select: { attempts: true, maxAttempts: true } })
      .catch(() => null);
    const nextAttempt = (current?.attempts ?? 0) + 1;

    if (current && nextAttempt < current.maxAttempts) {
      await runDbWrite(() =>
        prisma.asyncJob.update({
          where: { id: jobId },
          data: { status: "PENDING", attempts: nextAttempt, error: message },
        })
      ).catch(() => undefined);
      const retryDelay = Math.min(4000, 300 * Math.pow(2, nextAttempt - 1));
      setTimeout(() => {
        state.pendingIds.push(jobId);
        void drainQueue();
      }, retryDelay);
    } else {
      const failedJob = await runDbWrite(() =>
        prisma.asyncJob.update({
          where: { id: jobId },
          data: {
            status: "FAILED",
            attempts: nextAttempt,
            error: message,
            completedAt: new Date(),
          },
        })
      ).catch(() => null);
      if (failedJob) {
        updateJobCache({
          id: failedJob.id,
          type: failedJob.type,
          status: failedJob.status,
          sessionId: failedJob.sessionId,
          studentId: failedJob.studentId,
          attempts: failedJob.attempts,
          maxAttempts: failedJob.maxAttempts,
          error: failedJob.error,
          resultJson: failedJob.resultJson,
          createdAt: failedJob.createdAt.toISOString(),
          startedAt: failedJob.startedAt ? failedJob.startedAt.toISOString() : null,
          completedAt: failedJob.completedAt ? failedJob.completedAt.toISOString() : null,
        });
      }
      state.totalFailed += 1;
    }
  }
}

async function drainQueue(): Promise<void> {
  const state = getQueueState();
  if (state.draining) return;
  state.draining = true;

  try {
    while (state.pendingIds.length > 0 && state.activeWorkers < state.maxWorkers) {
      const nextJobId = state.pendingIds.shift();
      if (!nextJobId) break;

      state.activeWorkers += 1;
      void processSingleJob(nextJobId).finally(() => {
        state.activeWorkers = Math.max(0, state.activeWorkers - 1);
        if (state.pendingIds.length > 0) {
          setImmediate(() => {
            void drainQueue();
          });
        }
      });
    }
  } finally {
    state.draining = false;
  }
}

/**
 * Helper to await a job's completion within the same process (useful for optional ?sync=true mode).
 */
export async function waitForJobCompletion(jobId: string, timeoutMs = 45_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = await prisma.asyncJob.findUnique({ where: { id: jobId } });
    if (!job) return null;
    if (job.status === "COMPLETED" || job.status === "FAILED") {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return prisma.asyncJob.findUnique({ where: { id: jobId } });
}
