/**
 * Concurrency semaphore + sliding-window RPM rate limiter.
 * Protects the upstream Gemini API from burst saturation when 500 students
 * submit answers concurrently.
 */
export class ConcurrencyAndRateLimiter {
  private activeCount = 0;
  private waitQueue: Array<() => void> = [];
  private requestTimestamps: number[] = [];
  private readonly windowMs = 60_000;

  constructor(
    private readonly maxConcurrency: number,
    private readonly maxRequestsPerMinute: number
  ) {}

  getStats() {
    this.pruneExpiredTimestamps();
    return {
      active: this.activeCount,
      waiting: this.waitQueue.length,
      recentRequestsInWindow: this.requestTimestamps.length,
      maxConcurrency: this.maxConcurrency,
      maxRequestsPerMinute: this.maxRequestsPerMinute,
    };
  }

  private pruneExpiredTimestamps() {
    const cutoff = Date.now() - this.windowMs;
    while (
      this.requestTimestamps.length > 0 &&
      this.requestTimestamps[0] <= cutoff
    ) {
      this.requestTimestamps.shift();
    }
  }

  private async acquireConcurrencySlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.activeCount += 1;
  }

  private releaseConcurrencySlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  private async waitForRateLimitToken(): Promise<void> {
    while (true) {
      this.pruneExpiredTimestamps();
      if (this.requestTimestamps.length < this.maxRequestsPerMinute) {
        this.requestTimestamps.push(Date.now());
        return;
      }
      const oldest = this.requestTimestamps[0];
      const waitMs = Math.max(25, this.windowMs - (Date.now() - oldest) + 10);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquireConcurrencySlot();
    try {
      await this.waitForRateLimitToken();
      return await fn();
    } finally {
      this.releaseConcurrencySlot();
    }
  }
}
