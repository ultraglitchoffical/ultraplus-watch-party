interface BucketEntry {
  timestamps: number[];
}

export class SlidingWindowRateLimiter {
  private buckets: Map<string, BucketEntry> = new Map();

  check(key: string, maxRequests: number, windowMs: number): { allowed: boolean; retryAfterMs: number } {
    const now = Date.now();
    const cutoff = now - windowMs;
    const entry = this.buckets.get(key) || { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);

    if (entry.timestamps.length >= maxRequests) {
      const oldest = entry.timestamps[0] || now;
      const retryAfterMs = Math.max(100, oldest + windowMs - now);
      this.buckets.set(key, entry);
      return { allowed: false, retryAfterMs };
    }

    entry.timestamps.push(now);
    this.buckets.set(key, entry);
    return { allowed: true, retryAfterMs: 0 };
  }

  prune(maxAgeMs = 10 * 60 * 1000): void {
    const cutoff = Date.now() - maxAgeMs;
    for (const [key, entry] of this.buckets.entries()) {
      entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);
      if (entry.timestamps.length === 0) {
        this.buckets.delete(key);
      }
    }
  }
}

export const rateLimiter = new SlidingWindowRateLimiter();
