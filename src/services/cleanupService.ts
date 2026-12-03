import { getEnvironment } from '../config/environment.js';
import { rateLimiter } from './rateLimitService.js';
import { IRoomStore } from './roomStore.js';

export class CleanupService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private onRoomPruned?: (roomId: string, reason: string) => void;

  constructor(
    private readonly store: IRoomStore,
    onRoomPruned?: (roomId: string, reason: string) => void
  ) {
    this.onRoomPruned = onRoomPruned;
  }

  start(): void {
    if (this.timer) return;
    const env = getEnvironment();
    this.timer = setInterval(() => {
      this.runSweep().catch((err) => {
        console.warn('[CleanupService] Sweep warning:', err);
      });
    }, env.cleanupIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runSweep(now = Date.now()): Promise<number> {
    const env = getEnvironment();
    const rooms = await this.store.listAll();
    let removed = 0;

    for (const room of rooms) {
      const isExpired = now >= room.expiresAt;
      const isAbandonedEmpty =
        room.emptySince !== null &&
        room.emptySince !== undefined &&
        now - room.emptySince >= env.emptyRoomGraceMs;
      const isEndedStale =
        room.status === 'ENDED' && now - room.lastActivityAt >= Math.min(env.emptyRoomGraceMs, 120_000);

      if (isExpired || isAbandonedEmpty || isEndedStale) {
        await this.store.delete(room.id);
        this.onRoomPruned?.(room.id, isExpired ? 'Room TTL expired' : 'Abandoned empty room cleaned up');
        removed += 1;
      }
    }

    rateLimiter.prune();
    return removed;
  }
}
