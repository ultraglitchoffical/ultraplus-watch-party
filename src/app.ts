import http from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { Redis } from 'ioredis';
import { buildIceServers, getEnvironment, isOriginAllowed } from './config/environment.js';
import { getDefaultWatchPartyProvider, listProviderCapabilities } from './config/providerRegistry.js';
import {
  attachOptionalAuth,
  requireAdminOrCleanupSecret,
  requireWatchPartyAdmin
} from './middleware/authentication.js';
import { createIpRateLimitMiddleware } from './middleware/rateLimit.js';
import { CleanupService } from './services/cleanupService.js';
import { RoomService } from './services/roomService.js';
import { InMemoryRoomStore, IRoomStore, RedisRoomStore } from './services/roomStore.js';
import { getSupabasePersistenceStatus } from './services/supabaseClient.js';
import { verifyRoomSessionToken } from './services/tokenService.js';
import { createSocketServer, SocketServerHandle } from './socket/index.js';
import { RoomSessionTokenPayload } from './types/participant.js';
import { normalizeRoomCodeOrId, validateCreateRoomInput, validateJoinRoomInput } from './utils/validation.js';

export interface WatchPartyServerInstance {
  app: express.Express;
  httpServer: http.Server;
  roomService: RoomService;
  roomStore: IRoomStore;
  cleanupService: CleanupService;
  socketHandle: SocketServerHandle;
  start: (port?: number) => Promise<number>;
  shutdown: () => Promise<void>;
}

function extractRoomSession(req: express.Request, expectedRoomId?: string): RoomSessionTokenPayload | null {
  const headerToken = req.headers['x-watch-party-session'];
  const rawToken =
    typeof headerToken === 'string' && headerToken.trim()
      ? headerToken.trim()
      : typeof req.body?.sessionToken === 'string'
      ? req.body.sessionToken.trim()
      : '';
  if (!rawToken) return null;

  const verified = verifyRoomSessionToken(rawToken);
  if (!verified) return null;
  if (
    expectedRoomId &&
    expectedRoomId !== verified.roomId &&
    expectedRoomId.toUpperCase() !== verified.roomCode.toUpperCase()
  ) {
    return null;
  }
  return verified;
}

export async function createWatchPartyServer(): Promise<WatchPartyServerInstance> {
  const env = getEnvironment();
  const app = express();
  app.set('trust proxy', 1);

  let storeRedisClient: Redis | null = null;
  let roomStore: IRoomStore = new InMemoryRoomStore();

  if (env.redisUrl) {
    try {
      storeRedisClient = new Redis(env.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
      await storeRedisClient.connect();
      roomStore = new RedisRoomStore(storeRedisClient);
    } catch (err) {
      console.warn('[ultra-watch-party-server] Redis store connection unavailable, using in-memory room store:', err);
      storeRedisClient?.disconnect();
      storeRedisClient = null;
      roomStore = new InMemoryRoomStore();
    }
  }

  const roomService = new RoomService(roomStore);
  const httpServer = http.createServer(app);
  const socketHandle = await createSocketServer(httpServer, roomService);

  const cleanupService = new CleanupService(roomStore, undefined, { roomService });
  cleanupService.start();

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' }
    })
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (isOriginAllowed(origin, env)) {
          callback(null, true);
        } else {
          callback(new Error('Origin not allowed by CORS policy'));
        }
      },
      credentials: true,
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Watch-Party-Session', 'X-Cleanup-Secret']
    })
  );

  app.use(express.json({ limit: '256kb' }));
  app.use(attachOptionalAuth);

  // Root status & health/readiness endpoints (strictly zero secrets)
  app.get('/', (_req, res) => {
    res.status(200).json({
      ok: true,
      status: 'ok',
      service: 'ultra-watch-party-server',
      health: '/health'
    });
  });

  app.get('/health', async (_req, res) => {
    const publicRooms = await roomService.listPublicRooms();
    const persistence = getSupabasePersistenceStatus();
    res.status(200).json({
      status: 'ok',
      service: 'ultra-watch-party-server',
      uptimeSeconds: Math.floor(process.uptime()),
      storageMode: roomStore.mode,
      redisSocketAdapter: socketHandle.redisEnabled,
      supabasePersistence: {
        enabled: persistence.enabled,
        mode: persistence.mode,
        jwksConfigured: persistence.jwksConfigured
      },
      publicRoomCount: publicRooms.length,
      defaultProvider: getDefaultWatchPartyProvider(),
      maxParticipants: env.maxRoomCapacity,
      cleanupWorker: {
        running: cleanupService.getWorkerStats().running,
        inactivityThresholdMs: cleanupService.getWorkerStats().inactivityThresholdMs
      },
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/providers', (_req, res) => {
    const liveEnv = getEnvironment();
    res.status(200).json({
      ok: true,
      defaultProvider: getDefaultWatchPartyProvider(),
      cinesrcWatchPartySync: liveEnv.cinesrcWatchPartySync,
      maxParticipants: liveEnv.maxRoomCapacity,
      providers: listProviderCapabilities()
    });
  });

  app.get('/api/ice-servers', (req, res) => {
    const participantId = typeof req.query.participantId === 'string' ? req.query.participantId : undefined;
    const ice = buildIceServers(participantId, env);
    res.status(200).json({
      ok: true,
      ...ice
    });
  });

  app.get('/api/rooms', async (_req, res) => {
    const rooms = await roomService.listPublicRooms();
    const summary = roomService.getPublicDirectorySummary(rooms);
    res.status(200).json({
      ok: true,
      rooms,
      summary
    });
  });

  app.get(
    '/api/rooms/:codeOrId/preview',
    createIpRateLimitMiddleware({ bucketPrefix: 'preview', maxRequests: 60, windowMs: 60_000 }),
    async (req, res) => {
      const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
      if (!codeOrId) {
        res.status(400).json({ ok: false, error: 'Room code or ID is required.' });
        return;
      }

      const preview = await roomService.getPreviewByCodeOrId(codeOrId);
      if (!preview.exists) {
        res.status(404).json({ ok: false, error: 'Watch Party room not found or expired.' });
        return;
      }

      res.status(200).json({ ok: true, room: preview });
    }
  );

  app.post(
    '/api/rooms',
    createIpRateLimitMiddleware({ bucketPrefix: 'create_room', maxRequests: 15, windowMs: 60_000 }),
    async (req, res) => {
      if (req.authError) {
        const code = req.authError.reason === 'expired' ? 'AUTH_EXPIRED' : 'INVALID_AUTH_TOKEN';
        res.status(401).json({ ok: false, code, error: req.authError.message });
        return;
      }

      const validation = validateCreateRoomInput(req.body);
      if (!validation.valid) {
        res.status(400).json({ ok: false, error: validation.error });
        return;
      }

      const created = await roomService.createRoom(validation.data, req.authMember);
      if (!created.ok) {
        res.status(created.status).json({
          ok: false,
          code: created.code,
          error: created.error
        });
        return;
      }

      res.status(201).json(created);
    }
  );

  app.post(
    '/api/rooms/:codeOrId/join',
    createIpRateLimitMiddleware({ bucketPrefix: 'join_room', maxRequests: 40, windowMs: 60_000 }),
    async (req, res) => {
      if (req.authError) {
        const code = req.authError.reason === 'expired' ? 'AUTH_EXPIRED' : 'INVALID_AUTH_TOKEN';
        res.status(401).json({ ok: false, code, error: req.authError.message });
        return;
      }

      const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
      if (!codeOrId) {
        res.status(400).json({ ok: false, error: 'Room code or ID is required.' });
        return;
      }

      const validation = validateJoinRoomInput(req.body);
      if (!validation.valid) {
        res.status(400).json({ ok: false, error: validation.error });
        return;
      }

      const result = await roomService.joinRoom(codeOrId, validation.data, req.authMember);
      if (result.status === 'error') {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', error: result.error });
        return;
      }
      if (
        result.status === 'password_required' ||
        result.status === 'invalid_password' ||
        result.status === 'invalid_invite' ||
        result.status === 'unauthorized'
      ) {
        res.status(401).json({ ok: false, code: result.status.toUpperCase(), error: result.error });
        return;
      }
      if (
        result.status === 'locked' ||
        result.status === 'ended' ||
        result.status === 'full' ||
        result.status === 'banned' ||
        result.status === 'forbidden_profile'
      ) {
        res.status(403).json({ ok: false, code: result.status.toUpperCase(), error: result.error });
        return;
      }

      if (result.status === 'joined' || result.status === 'waiting_approval') {
        socketHandle.io.to(`room:${result.room.id}`).emit('room:snapshot', result.room);
      }

      res.status(200).json({
        ok: true,
        ...result
      });
    }
  );

  // Persisted Chat History Endpoint (protected by room session token; never leaks private history)
  app.get(
    '/api/rooms/:codeOrId/messages',
    createIpRateLimitMiddleware({ bucketPrefix: 'messages', maxRequests: 60, windowMs: 60_000 }),
    async (req, res) => {
      const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
      if (!codeOrId) {
        res.status(400).json({ ok: false, error: 'Room ID is required.' });
        return;
      }

      const session = extractRoomSession(req, codeOrId);
      if (!session) {
        res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Valid room session token required.' });
        return;
      }

      const inRoom = await roomService.isParticipantInRoom(session.roomId, session.participantId);
      if (!inRoom) {
        res.status(403).json({ ok: false, code: 'FORBIDDEN', error: 'Participant is not an active member of this room.' });
        return;
      }

      const result = await roomService.getPersistedMessages(session.roomId);
      if (!result.ok) {
        res.status(404).json({ ok: false, error: result.error });
        return;
      }
      res.status(200).json({ ok: true, messages: result.messages });
    }
  );

  // Invitations API (host-controlled durable Supabase invitations)
  app.get('/api/rooms/:codeOrId/invitations', async (req, res) => {
    const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
    const session = extractRoomSession(req, codeOrId);
    if (!session) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Valid room session token required.' });
      return;
    }

    const result = await roomService.listInvitations(session.roomId, session.participantId);
    if (!result.ok) {
      res.status(result.status).json({ ok: false, error: result.error });
      return;
    }
    res.status(200).json({ ok: true, invitations: result.invitations });
  });

  app.post(
    '/api/rooms/:codeOrId/invitations',
    createIpRateLimitMiddleware({ bucketPrefix: 'invite_create', maxRequests: 25, windowMs: 60_000 }),
    async (req, res) => {
      const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
      const session = extractRoomSession(req, codeOrId);
      if (!session) {
        res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Valid room session token required.' });
        return;
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await roomService.createInvitation(session.roomId, session.participantId, {
        invitedEmail: body.invitedEmail,
        invitedProfileId: body.invitedProfileId,
        role: body.role === 'cohost' ? 'cohost' : 'participant',
        maxUses: Number.isFinite(Number(body.maxUses)) ? Number(body.maxUses) : 1,
        expiresInHours: Number.isFinite(Number(body.expiresInHours)) ? Number(body.expiresInHours) : 24
      });

      if (!result.ok) {
        res.status(result.status).json({ ok: false, error: result.error });
        return;
      }

      res.status(201).json({
        ok: true,
        invitation: result.invitation,
        inviteToken: result.inviteToken
      });
    }
  );

  app.post('/api/rooms/:codeOrId/invitations/:invitationId/revoke', async (req, res) => {
    const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
    const session = extractRoomSession(req, codeOrId);
    if (!session) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Valid room session token required.' });
      return;
    }

    const result = await roomService.revokeInvitation(
      session.roomId,
      session.participantId,
      String(req.params.invitationId || '')
    );
    if (!result.ok) {
      res.status(result.status).json({ ok: false, error: result.error });
      return;
    }
    res.status(200).json({ ok: true });
  });

  // Moderation Reports API (writes to public.watch_party_reports)
  app.post(
    '/api/rooms/:codeOrId/reports',
    createIpRateLimitMiddleware({ bucketPrefix: 'report', maxRequests: 12, windowMs: 60_000 }),
    async (req, res) => {
      const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
      const session = extractRoomSession(req, codeOrId);
      if (!session) {
        res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Valid room session token required.' });
        return;
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await roomService.submitReport(session.roomId, session.participantId, {
        reportedParticipantId: body.reportedParticipantId,
        reportedMessageId: body.reportedMessageId,
        reason: String(body.reason || ''),
        category: body.category,
        details: body.details
      });

      if (!result.ok) {
        res.status(result.status).json({ ok: false, error: result.error });
        return;
      }

      res.status(201).json({ ok: true, report: result.report });
    }
  );

  app.get('/api/rooms/:codeOrId/reports', async (req, res) => {
    const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
    const session = extractRoomSession(req, codeOrId);
    if (!session) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Valid room session token required.' });
      return;
    }

    const result = await roomService.listReportsForHost(session.roomId, session.participantId);
    if (!result.ok) {
      res.status(result.status).json({ ok: false, error: result.error });
      return;
    }
    res.status(200).json({ ok: true, reports: result.reports });
  });

  // =========================================================================
  // ADMIN WATCH PARTY CLEANUP & MANAGEMENT API (Strictly Server-Verified)
  // =========================================================================

  app.get(
    '/api/admin/watch-parties',
    createIpRateLimitMiddleware({ bucketPrefix: 'admin_wp_list', maxRequests: 60, windowMs: 60_000 }),
    requireWatchPartyAdmin,
    async (req, res) => {
      const allRooms = await roomService.listAdminRooms();
      const filter = typeof req.query.filter === 'string' ? req.query.filter.trim().toLowerCase() : 'all';
      const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

      const activeCount = allRooms.filter(
        (r) => r.status !== 'EXPIRED' && r.status !== 'ENDED' && r.status !== 'CANCELLED' && r.participantCount > 0
      ).length;
      const abandonedCount = allRooms.filter((r) => r.isAbandoned).length;
      const eligibleForCleanupCount = allRooms.filter((r) => r.isEligibleForCleanup).length;
      const expiredCount = allRooms.filter(
        (r) => r.status === 'EXPIRED' || r.status === 'ENDED' || r.status === 'CANCELLED'
      ).length;

      let filtered = allRooms;
      if (filter === 'active') {
        filtered = filtered.filter(
          (r) => r.status !== 'EXPIRED' && r.status !== 'ENDED' && r.status !== 'CANCELLED' && r.participantCount > 0
        );
      } else if (filter === 'abandoned') {
        filtered = filtered.filter((r) => r.isAbandoned);
      } else if (filter === 'eligible') {
        filtered = filtered.filter((r) => r.isEligibleForCleanup);
      } else if (filter === 'expired') {
        filtered = filtered.filter(
          (r) => r.status === 'EXPIRED' || r.status === 'ENDED' || r.status === 'CANCELLED'
        );
      }

      if (search) {
        filtered = filtered.filter(
          (r) =>
            r.partyName.toLowerCase().includes(search) ||
            r.roomCode.toLowerCase().includes(search) ||
            r.hostName.toLowerCase().includes(search) ||
            r.content.title.toLowerCase().includes(search) ||
            r.id.toLowerCase().includes(search)
        );
      }

      res.status(200).json({
        ok: true,
        rooms: filtered,
        stats: {
          total: allRooms.length,
          activeCount,
          abandonedCount,
          eligibleForCleanupCount,
          expiredCount
        },
        worker: cleanupService.getWorkerStats()
      });
    }
  );

  app.delete(
    '/api/admin/watch-parties/:codeOrId',
    createIpRateLimitMiddleware({ bucketPrefix: 'admin_wp_delete', maxRequests: 40, windowMs: 60_000 }),
    requireWatchPartyAdmin,
    async (req, res) => {
      const codeOrId = normalizeRoomCodeOrId(req.params.codeOrId);
      if (!codeOrId) {
        res.status(400).json({ ok: false, error: 'Room code or ID is required.' });
        return;
      }

      const target = await roomService.getRoomOrLoad(codeOrId);
      if (!target) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Watch Party room not found.' });
        return;
      }

      const rawReason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : '';
      const reason = rawReason || `Manually removed by administrator (${req.authMember?.email || 'Admin'})`;

      const removeRes = await roomService.expireOrRemoveRoom({
        roomId: target.id,
        status: 'ENDED',
        reason,
        force: true
      });

      await cleanupService.recordManualDeletionLog({
        roomId: target.id,
        roomCode: target.roomCode,
        partyName: target.partyName,
        participantsAtCheck: removeRes.participantsAtCheck,
        triggeredByUserId: req.authMember?.userId,
        triggeredByEmail: req.authMember?.email,
        reason,
        success: removeRes.ok,
        error: removeRes.error
      });

      if (!removeRes.ok) {
        res.status(500).json({ ok: false, error: removeRes.error || 'Failed to delete Watch Party room.' });
        return;
      }

      res.status(200).json({
        ok: true,
        deletedRoomId: target.id,
        roomCode: target.roomCode,
        partyName: target.partyName,
        participantsDisconnected: removeRes.participantsAtCheck,
        reason
      });
    }
  );

  app.post(
    '/api/admin/watch-parties/cleanup',
    createIpRateLimitMiddleware({ bucketPrefix: 'admin_wp_cleanup', maxRequests: 20, windowMs: 60_000 }),
    requireWatchPartyAdmin,
    async (req, res) => {
      const includeAllAbandoned = Boolean(req.body?.includeAllAbandoned);
      const result = await cleanupService.runDetailedSweep({
        triggerSource: 'manual',
        triggeredByUserId: req.authMember?.userId || null,
        triggeredByEmail: req.authMember?.email || null,
        includeAllAbandoned
      });
      res.status(200).json({ ok: result.ok, result });
    }
  );

  app.post(
    '/api/admin/watch-parties/cleanup/cron',
    createIpRateLimitMiddleware({ bucketPrefix: 'cron_wp_cleanup', maxRequests: 20, windowMs: 60_000 }),
    requireAdminOrCleanupSecret,
    async (req, res) => {
      const includeAllAbandoned = Boolean(req.body?.includeAllAbandoned);
      const result = await cleanupService.runDetailedSweep({
        triggerSource: req.cleanupTriggerSource || 'cron',
        triggeredByUserId: req.authMember?.userId || null,
        triggeredByEmail: req.authMember?.email || null,
        includeAllAbandoned
      });
      res.status(200).json({ ok: result.ok, result });
    }
  );

  app.get(
    '/api/admin/watch-parties/cleanup-logs',
    createIpRateLimitMiddleware({ bucketPrefix: 'admin_wp_logs', maxRequests: 60, windowMs: 60_000 }),
    requireWatchPartyAdmin,
    async (req, res) => {
      const rawLimit = Number(req.query.limit);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(250, Math.floor(rawLimit))) : 100;
      const logs = await cleanupService.getCleanupLogs(limit);
      res.status(200).json({
        ok: true,
        logs,
        worker: cleanupService.getWorkerStats()
      });
    }
  );

  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.message?.includes('CORS policy')) {
      res.status(403).json({ ok: false, error: 'CORS origin denied.' });
      return;
    }
    res.status(500).json({ ok: false, error: 'Internal Watch Party server error.' });
  });

  const start = async (port = env.port): Promise<number> => {
    return new Promise((resolve) => {
      httpServer.listen(port, '0.0.0.0', () => {
        const addr = httpServer.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve(actualPort);
      });
    });
  };

  const shutdown = async (): Promise<void> => {
    cleanupService.stop();
    roomService.clearAllTimers();
    await new Promise<void>((resolve) => {
      socketHandle.io.close(() => resolve());
    });
    if (httpServer.listening) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
    await socketHandle.closeRedis();
    if (storeRedisClient) {
      await storeRedisClient.quit().catch(() => {});
    }
    await roomStore.close();
  };

  return {
    app,
    httpServer,
    roomService,
    roomStore,
    cleanupService,
    socketHandle,
    start,
    shutdown
  };
}
