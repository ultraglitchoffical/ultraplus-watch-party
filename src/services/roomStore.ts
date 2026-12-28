import { Redis } from 'ioredis';
import { WatchPartyRoomInternal } from '../types/room.js';

export interface IRoomStore {
  readonly mode: 'memory' | 'redis';
  getById(roomId: string): Promise<WatchPartyRoomInternal | null>;
  getByCodeOrId(codeOrId: string): Promise<WatchPartyRoomInternal | null>;
  save(room: WatchPartyRoomInternal): Promise<void>;
  delete(roomId: string): Promise<void>;
  listAll(): Promise<WatchPartyRoomInternal[]>;
  listPublic(): Promise<WatchPartyRoomInternal[]>;
  close(): Promise<void>;
}

export class InMemoryRoomStore implements IRoomStore {
  public readonly mode = 'memory' as const;
  private roomsById: Map<string, WatchPartyRoomInternal> = new Map();
  private idByCode: Map<string, string> = new Map();

  async getById(roomId: string): Promise<WatchPartyRoomInternal | null> {
    return this.roomsById.get(roomId) || null;
  }

  async getByCodeOrId(codeOrId: string): Promise<WatchPartyRoomInternal | null> {
    const clean = codeOrId.trim();
    const direct = this.roomsById.get(clean);
    if (direct) return direct;
    const mappedId = this.idByCode.get(clean.toUpperCase());
    if (mappedId) {
      return this.roomsById.get(mappedId) || null;
    }
    return null;
  }

  async save(room: WatchPartyRoomInternal): Promise<void> {
    this.roomsById.set(room.id, room);
    this.idByCode.set(room.roomCode.toUpperCase(), room.id);
  }

  async delete(roomId: string): Promise<void> {
    const existing = this.roomsById.get(roomId);
    if (existing) {
      this.idByCode.delete(existing.roomCode.toUpperCase());
      this.roomsById.delete(roomId);
    }
  }

  async listAll(): Promise<WatchPartyRoomInternal[]> {
    return Array.from(this.roomsById.values());
  }

  async listPublic(): Promise<WatchPartyRoomInternal[]> {
    return Array.from(this.roomsById.values()).filter(
      (r) =>
        r.privacy === 'public' &&
        r.status !== 'ENDED' &&
        r.status !== 'CANCELLED' &&
        r.status !== 'EXPIRED'
    );
  }

  async close(): Promise<void> {
    this.roomsById.clear();
    this.idByCode.clear();
  }
}

const REDIS_ROOM_PREFIX = 'ultra:wp:room:';
const REDIS_CODE_PREFIX = 'ultra:wp:code:';
const REDIS_PUBLIC_SET = 'ultra:wp:public_rooms';
const REDIS_ALL_SET = 'ultra:wp:all_rooms';

export class RedisRoomStore implements IRoomStore {
  public readonly mode = 'redis' as const;
  private redis: Redis;
  private fallback: InMemoryRoomStore = new InMemoryRoomStore();

  constructor(redisClient: Redis) {
    this.redis = redisClient;
  }

  async getById(roomId: string): Promise<WatchPartyRoomInternal | null> {
    try {
      const raw = await this.redis.get(`${REDIS_ROOM_PREFIX}${roomId}`);
      if (!raw) return this.fallback.getById(roomId);
      const parsed = JSON.parse(raw) as WatchPartyRoomInternal;
      await this.fallback.save(parsed);
      return parsed;
    } catch {
      return this.fallback.getById(roomId);
    }
  }

  async getByCodeOrId(codeOrId: string): Promise<WatchPartyRoomInternal | null> {
    const clean = codeOrId.trim();
    const byId = await this.getById(clean);
    if (byId) return byId;

    try {
      const mappedId = await this.redis.get(`${REDIS_CODE_PREFIX}${clean.toUpperCase()}`);
      if (!mappedId) return this.fallback.getByCodeOrId(clean);
      return this.getById(mappedId);
    } catch {
      return this.fallback.getByCodeOrId(clean);
    }
  }

  async save(room: WatchPartyRoomInternal): Promise<void> {
    await this.fallback.save(room);
    const ttlSeconds = Math.max(60, Math.ceil((room.expiresAt - Date.now()) / 1000));
    try {
      const multi = this.redis.multi();
      multi.set(`${REDIS_ROOM_PREFIX}${room.id}`, JSON.stringify(room), 'EX', ttlSeconds);
      multi.set(`${REDIS_CODE_PREFIX}${room.roomCode.toUpperCase()}`, room.id, 'EX', ttlSeconds);
      multi.sadd(REDIS_ALL_SET, room.id);
      if (
        room.privacy === 'public' &&
        room.status !== 'ENDED' &&
        room.status !== 'CANCELLED' &&
        room.status !== 'EXPIRED'
      ) {
        multi.sadd(REDIS_PUBLIC_SET, room.id);
      } else {
        multi.srem(REDIS_PUBLIC_SET, room.id);
      }
      await multi.exec();
    } catch (err) {
      console.warn('[RedisRoomStore] Redis save failed, keeping in-memory copy:', err);
    }
  }

  async delete(roomId: string): Promise<void> {
    const existing = await this.fallback.getById(roomId);
    await this.fallback.delete(roomId);
    try {
      const multi = this.redis.multi();
      multi.del(`${REDIS_ROOM_PREFIX}${roomId}`);
      if (existing) {
        multi.del(`${REDIS_CODE_PREFIX}${existing.roomCode.toUpperCase()}`);
      }
      multi.srem(REDIS_PUBLIC_SET, roomId);
      multi.srem(REDIS_ALL_SET, roomId);
      await multi.exec();
    } catch {}
  }

  async listAll(): Promise<WatchPartyRoomInternal[]> {
    try {
      const ids = await this.redis.smembers(REDIS_ALL_SET);
      if (!ids || ids.length === 0) return this.fallback.listAll();
      const pipeline = this.redis.pipeline();
      ids.forEach((id) => pipeline.get(`${REDIS_ROOM_PREFIX}${id}`));
      const results = await pipeline.exec();
      const rooms: WatchPartyRoomInternal[] = [];
      for (const [err, value] of results || []) {
        if (!err && typeof value === 'string') {
          try {
            rooms.push(JSON.parse(value) as WatchPartyRoomInternal);
          } catch {}
        }
      }
      return rooms;
    } catch {
      return this.fallback.listAll();
    }
  }

  async listPublic(): Promise<WatchPartyRoomInternal[]> {
    try {
      const ids = await this.redis.smembers(REDIS_PUBLIC_SET);
      if (!ids || ids.length === 0) return [];
      const pipeline = this.redis.pipeline();
      ids.forEach((id) => pipeline.get(`${REDIS_ROOM_PREFIX}${id}`));
      const results = await pipeline.exec();
      const rooms: WatchPartyRoomInternal[] = [];
      for (const [err, value] of results || []) {
        if (!err && typeof value === 'string') {
          try {
            const room = JSON.parse(value) as WatchPartyRoomInternal;
            if (
              room.privacy === 'public' &&
              room.status !== 'ENDED' &&
              room.status !== 'CANCELLED' &&
              room.status !== 'EXPIRED'
            ) {
              rooms.push(room);
            }
          } catch {}
        }
      }
      return rooms;
    } catch {
      return this.fallback.listPublic();
    }
  }

  async close(): Promise<void> {
    await this.fallback.close();
  }
}
