import { getEnvironment } from '../config/environment.js';
import {
  WatchPartyCleanupAction,
  WatchPartyCleanupLogEntry,
  WatchPartyCleanupRunResult,
  WatchPartyCleanupTriggerSource,
  WatchPartyRoomInternal
} from '../types/room.js';
import { generateEntityId, generateUuid } from '../utils/identifiers.js';
import { rateLimiter } from './rateLimitService.js';
import { RoomService } from './roomService.js';
import { IRoomStore } from './roomStore.js';
import { SupabaseWatchPartyRepository, supabaseWatchPartyRepository } from './supabaseRepository.js';

export interface CleanupSweepOptions {
  now?: number;
  triggerSource?: WatchPartyCleanupTriggerSource;
  triggeredByUserId?: string | null;
  triggeredByEmail?: string | null;
  includeAllAbandoned?: boolean;
  inactivityExpirationMsOverride?: number;
  maxRetriesOverride?: number;
  retryDelayMs?: number;
}

export class CleanupService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private onRoomPruned?: (roomId: string, reason: string) => void;
  private roomService?: RoomService;
  private repository: SupabaseWatchPartyRepository;
  private activeSweepPromise: Promise<WatchPartyCleanupRunResult> | null = null;
  private logHistory: WatchPartyCleanupLogEntry[] = [];
  private lastRunSummary: WatchPartyCleanupRunResult | null = null;
  private totalRuns = 0;
  private totalExpired = 0;
  private totalFailed = 0;
  private defaultRetryDelayMs: number;

  constructor(
    private readonly store: IRoomStore,
    onRoomPruned?: (roomId: string, reason: string) => void,
    options?: {
      roomService?: RoomService;
      repository?: SupabaseWatchPartyRepository;
      retryDelayMs?: number;
    }
  ) {
    this.onRoomPruned = onRoomPruned;
    this.roomService = options?.roomService;
    this.repository = options?.repository || supabaseWatchPartyRepository;
    this.defaultRetryDelayMs = typeof options?.retryDelayMs === 'number' ? options.retryDelayMs : 150;
  }

  setRoomService(roomService: RoomService): void {
    this.roomService = roomService;
  }

  start(): void {
    if (this.timer) return;
    const env = getEnvironment();
    this.timer = setInterval(() => {
      this.runDetailedSweep({ triggerSource: 'scheduled' }).catch((err) => {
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

  private async recordLog(entry: WatchPartyCleanupLogEntry): Promise<void> {
    this.logHistory.unshift(entry);
    if (this.logHistory.length > 250) {
      this.logHistory = this.logHistory.slice(0, 250);
    }
    if (this.repository.isEnabled()) {
      await this.repository.insertCleanupLog(entry);
    }
  }

  async recordManualDeletionLog(params: {
    roomId: string;
    roomCode?: string;
    partyName?: string;
    participantsAtCheck: number;
    triggeredByUserId?: string | null;
    triggeredByEmail?: string | null;
    reason?: string;
    success: boolean;
    error?: string;
  }): Promise<void> {
    const entry: WatchPartyCleanupLogEntry = {
      id: generateUuid(),
      runId: generateEntityId('manual'),
      triggerSource: 'manual',
      triggeredByUserId: params.triggeredByUserId || null,
      triggeredByEmail: params.triggeredByEmail || null,
      partyId: params.roomId,
      roomCode: params.roomCode || null,
      partyName: params.partyName || null,
      action: 'manual_delete',
      status: params.success ? 'success' : 'failed',
      reason: params.success ? params.reason || 'Manually removed by administrator' : params.error || 'Manual delete failed',
      participantsAtCheck: params.participantsAtCheck,
      retryCount: 0,
      createdAt: new Date().toISOString()
    };
    await this.recordLog(entry);
  }

  async getCleanupLogs(limit = 100): Promise<WatchPartyCleanupLogEntry[]> {
    const cleanLimit = Math.max(1, Math.min(250, limit));
    if (!this.repository.isEnabled()) {
      return this.logHistory.slice(0, cleanLimit);
    }

    const dbLogs = await this.repository.listCleanupLogs(cleanLimit);
    if (dbLogs.length === 0) {
      return this.logHistory.slice(0, cleanLimit);
    }

    const seen = new Set(dbLogs.map((l) => l.id));
    const merged = [...dbLogs, ...this.logHistory.filter((l) => !seen.has(l.id))];
    merged.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return merged.slice(0, cleanLimit);
  }

  getWorkerStats(): {
    running: boolean;
    inFlight: boolean;
    totalRuns: number;
    totalExpired: number;
    totalFailed: number;
    inactivityThresholdMs: number;
    lastRunSummary: WatchPartyCleanupRunResult | null;
  } {
    const env = getEnvironment();
    return {
      running: Boolean(this.timer),
      inFlight: Boolean(this.activeSweepPromise),
      totalRuns: this.totalRuns,
      totalExpired: this.totalExpired,
      totalFailed: this.totalFailed,
      inactivityThresholdMs: env.inactivityExpirationMs,
      lastRunSummary: this.lastRunSummary
    };
  }

  async runSweep(now = Date.now()): Promise<number> {
    const result = await this.runDetailedSweep({ now, triggerSource: 'scheduled' });
    return result.expiredCount;
  }

  async runDetailedSweep(options: CleanupSweepOptions = {}): Promise<WatchPartyCleanupRunResult> {
    const runId = generateEntityId('wp_sweep');
    const triggerSource: WatchPartyCleanupTriggerSource = options.triggerSource || 'scheduled';
    const startedAt = new Date().toISOString();

    if (this.activeSweepPromise) {
      await this.activeSweepPromise.catch(() => undefined);
      return {
        ok: true,
        runId,
        triggerSource,
        skippedConcurrent: true,
        checkedCount: 0,
        expiredCount: 0,
        deletedCount: 0,
        failedCount: 0,
        retriedCount: 0,
        expiredRoomIds: [],
        errors: [],
        startedAt,
        finishedAt: new Date().toISOString()
      };
    }

    this.activeSweepPromise = this.executeSweepInternal(runId, startedAt, options);
    try {
      const result = await this.activeSweepPromise;
      this.lastRunSummary = result;
      return result;
    } finally {
      this.activeSweepPromise = null;
    }
  }

  private async executeSweepInternal(
    runId: string,
    startedAt: string,
    options: CleanupSweepOptions
  ): Promise<WatchPartyCleanupRunResult> {
    const env = getEnvironment();
    const now = options.now ?? Date.now();
    const triggerSource: WatchPartyCleanupTriggerSource = options.triggerSource || 'scheduled';
    const inactivityThresholdMs =
      typeof options.inactivityExpirationMsOverride === 'number' && options.inactivityExpirationMsOverride > 0
        ? options.inactivityExpirationMsOverride
        : env.inactivityExpirationMs;
    const maxRetries = Math.max(1, options.maxRetriesOverride ?? env.cleanupMaxRetries);
    const retryDelayMs = Math.max(0, options.retryDelayMs ?? this.defaultRetryDelayMs);

    const byId = new Map<string, WatchPartyRoomInternal>();
    const storeRooms = await this.store.listAll();
    for (const r of storeRooms) {
      byId.set(r.id, r);
    }

    if (this.repository.isEnabled()) {
      const dbRooms = await this.repository.listRoomsForAdminCleanup(300);
      for (const r of dbRooms) {
        if (!byId.has(r.id)) {
          byId.set(r.id, r);
        }
      }
    }

    const candidates = Array.from(byId.values());
    let expiredCount = 0;
    let deletedCount = 0;
    let failedCount = 0;
    let retriedCount = 0;
    const expiredRoomIds: string[] = [];
    const errors: Array<{ roomId: string; message: string; retryCount: number }> = [];

    for (const room of candidates) {
      const activeParticipants = room.participants.length + room.waitingRoom.length;
      const isTerminal =
        room.status === 'EXPIRED' || room.status === 'ENDED' || room.status === 'CANCELLED';
      const lastMeaningfulActivity =
        room.lastActivityAt || Date.parse(room.updatedAt) || Date.parse(room.createdAt) || now;
      const lastPresence = room.lastActiveAt || lastMeaningfulActivity;
      const inactivityElapsed = now - lastMeaningfulActivity;

      const isTtlExpired = now >= room.expiresAt;
      const isInactive24h =
        !isTerminal && activeParticipants === 0 && inactivityElapsed >= inactivityThresholdMs;
      const isManualAbandoned =
        Boolean(options.includeAllAbandoned) && !isTerminal && activeParticipants === 0;
      const isStaleEndedInStore =
        room.status === 'ENDED' &&
        activeParticipants === 0 &&
        now - lastPresence >= env.emptyRoomGraceMs &&
        storeRooms.some((sr) => sr.id === room.id);

      // Protect active rooms: never expire solely because playback is paused when participants remain
      if (activeParticipants > 0 && !isTtlExpired) {
        continue;
      }

      if (!isTtlExpired && !isInactive24h && !isManualAbandoned && !isStaleEndedInStore) {
        continue;
      }

      const action: WatchPartyCleanupAction = isTtlExpired
        ? 'ttl_expired'
        : isManualAbandoned && !isInactive24h
        ? 'abandoned_cleanup'
        : 'expired_inactive';

      const reason = isTtlExpired
        ? 'Room maximum TTL reached'
        : isManualAbandoned && !isInactive24h
        ? 'Abandoned empty room cleaned up by administrator'
        : `Automatically expired after ${Math.max(1, Math.round(inactivityThresholdMs / 3600_000))} hours of inactivity with zero active participants.`;

      let attempt = 0;
      let completed = false;
      let didRemove = false;
      let lastErrMessage = '';

      while (attempt < maxRetries && !completed) {
        attempt += 1;
        try {
          if (this.roomService) {
            const res = await this.roomService.expireOrRemoveRoom({
              roomId: room.id,
              status: isStaleEndedInStore ? 'ENDED' : 'EXPIRED',
              reason,
              force: isTtlExpired,
              now
            });
            if (!res.ok) {
              throw new Error(res.error || 'Cleanup persistence failed');
            }
            didRemove = res.removed;
            completed = true;
          } else {
            await this.store.delete(room.id);
            didRemove = true;
            completed = true;
          }

          if (didRemove) {
            expiredCount += 1;
            deletedCount += 1;
            expiredRoomIds.push(room.id);
            this.onRoomPruned?.(room.id, reason);

            await this.recordLog({
              id: generateUuid(),
              runId,
              triggerSource,
              triggeredByUserId: options.triggeredByUserId || null,
              triggeredByEmail: options.triggeredByEmail || null,
              partyId: room.id,
              roomCode: room.roomCode,
              partyName: room.partyName,
              action,
              status: 'success',
              reason,
              participantsAtCheck: activeParticipants,
              retryCount: attempt - 1,
              details: {
                lastActivityAt: new Date(lastMeaningfulActivity).toISOString(),
                lastActiveAt: new Date(lastPresence).toISOString(),
                inactivityElapsedMs: inactivityElapsed
              },
              createdAt: new Date().toISOString()
            });
          }
        } catch (err: any) {
          lastErrMessage = err?.message || 'Unknown cleanup error';
          if (attempt < maxRetries) {
            retriedCount += 1;
            if (retryDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
            }
          }
        }
      }

      if (!completed) {
        failedCount += 1;
        errors.push({
          roomId: room.id,
          message: lastErrMessage || 'Cleanup failed after retries',
          retryCount: attempt
        });

        await this.recordLog({
          id: generateUuid(),
          runId,
          triggerSource,
          triggeredByUserId: options.triggeredByUserId || null,
          triggeredByEmail: options.triggeredByEmail || null,
          partyId: room.id,
          roomCode: room.roomCode,
          partyName: room.partyName,
          action: 'retry_failed',
          status: 'failed',
          reason: lastErrMessage,
          participantsAtCheck: activeParticipants,
          retryCount: attempt,
          createdAt: new Date().toISOString()
        });
      }
    }

    rateLimiter.prune();
    this.totalRuns += 1;
    this.totalExpired += expiredCount;
    this.totalFailed += failedCount;

    return {
      ok: failedCount === 0,
      runId,
      triggerSource,
      skippedConcurrent: false,
      checkedCount: candidates.length,
      expiredCount,
      deletedCount,
      failedCount,
      retriedCount,
      expiredRoomIds,
      errors,
      startedAt,
      finishedAt: new Date().toISOString()
    };
  }
}
