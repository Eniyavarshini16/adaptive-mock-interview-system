import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  sqliteConfigured: boolean | undefined;
  sqliteWriteChain: Promise<unknown> | undefined;
};

function resolveDatabaseUrl(): string {
  const raw = process.env.DATABASE_URL ?? "file:./dev.db";
  if (!raw.startsWith("file:")) return raw;

  // Ensure SQLite has generous socket/busy timeouts under heavy concurrent bursts
  const hasQuery = raw.includes("?");
  const params = new URLSearchParams(hasQuery ? raw.slice(raw.indexOf("?") + 1) : "");
  if (!params.has("connection_limit")) params.set("connection_limit", "10");
  if (!params.has("socket_timeout")) params.set("socket_timeout", "30");
  if (!params.has("busy_timeout")) params.set("busy_timeout", "10000");
  const base = hasQuery ? raw.slice(0, raw.indexOf("?")) : raw;
  return `${base}?${params.toString()}`;
}

function createPrismaClient() {
  return new PrismaClient({
    datasources: {
      db: { url: resolveDatabaseUrl() },
    },
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export function isSqlite(): boolean {
  return (process.env.DATABASE_URL ?? "file:./dev.db").startsWith("file:");
}

/**
 * Configures SQLite for concurrent workloads (WAL mode + busy timeout).
 * Safe no-op when running against PostgreSQL in production.
 */
export async function ensureDbReady(): Promise<void> {
  if (globalForPrisma.sqliteConfigured) return;

  if (isSqlite()) {
    try {
      await prisma.$queryRawUnsafe("PRAGMA journal_mode = WAL;");
      await prisma.$queryRawUnsafe("PRAGMA synchronous = NORMAL;");
      await prisma.$queryRawUnsafe("PRAGMA busy_timeout = 10000;");
      await prisma.$queryRawUnsafe("PRAGMA foreign_keys = ON;");
    } catch {
      // Ignore pragma contention if another initialization ran simultaneously
    }
  }
  globalForPrisma.sqliteConfigured = true;
}

/**
 * Serializes write operations on SQLite so 500 concurrent requests queue cleanly
 * in memory (sub-ms per WAL write) instead of hitting SQLITE_BUSY / P1008 timeouts.
 * Zero-overhead pass-through when running against PostgreSQL.
 */
export async function runDbWrite<T>(operation: () => Promise<T>): Promise<T> {
  if (!isSqlite()) {
    return operation();
  }

  const previous = globalForPrisma.sqliteWriteChain ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  globalForPrisma.sqliteWriteChain = previous.then(
    () => next,
    () => next
  );

  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
  }
}
