import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { io as createSocketClient, Socket } from 'socket.io-client';
import { createWatchPartyServer, WatchPartyServerInstance } from '../src/app.js';
import { getEnvironment } from '../src/config/environment.js';
import { CleanupService } from '../src/services/cleanupService.js';
import { InMemoryRoomStore } from '../src/services/roomStore.js';
import { clearJwksCache } from '../src/services/tokenService.js';
import { WatchPartyRoomInternal } from '../src/types/room.js';

function waitForEvent<T = any>(socket: Socket, eventName: string, timeoutMs = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event "${eventName}"`));
    }, timeoutMs);
    socket.once(eventName, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function emitAck<T = any>(
  socket: Socket,
  eventName: string,
  payload: unknown
): Promise<{ ok: boolean; error?: string; data?: T }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for ${eventName}`)), 4000);
    socket.emit(eventName, payload, (res: { ok: boolean; error?: string; data?: T }) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

async function connectRoomSocket(
  baseUrl: string,
  roomId: string,
  sessionToken: string
): Promise<Socket> {
  const socket = createSocketClient(baseUrl, {
    transports: ['websocket'],
    reconnection: false
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
  const ack = await emitAck(socket, 'room:subscribe', { roomId, sessionToken });
  assert.equal(ack.ok, true, `Expected room:subscribe to succeed, got: ${ack.error}`);
  return socket;
}

function signEs256Jwt(params: {
  privateKey: crypto.KeyObject;
  kid: string;
  iss: string;
  sub: string;
  email: string;
  emailVerified?: boolean;
  appMetadataRole?: string;
  expOffsetSec?: number;
}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: params.kid })).toString(
    'base64url'
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: params.iss,
      sub: params.sub,
      aud: 'authenticated',
      role: 'authenticated',
      email: params.email,
      email_verified: params.emailVerified ?? true,
      app_metadata: params.appMetadataRole ? { role: params.appMetadataRole } : {},
      user_metadata: {
        full_name: params.email.split('@')[0],
        email_verified: params.emailVerified ?? true
      },
      iat: nowSec,
      exp: nowSec + (params.expOffsetSec ?? 3600)
    })
  ).toString('base64url');

  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: params.privateKey,
    dsaEncoding: 'ieee-p1363'
  });
  return `${signingInput}.${sig.toString('base64url')}`;
}

test('ULTRA+ Watch Party Admin Cleanup & 24-Hour Inactivity Expiration Suite', async (t) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const kid = 'admin-cleanup-test-key';
  jwk.kid = kid;
  jwk.use = 'sig';
  jwk.alg = 'ES256';

  const jwksServer = http.createServer((req, res) => {
    if (req.url === '/auth/v1/.well-known/jwks.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  const jwksPort = (jwksServer.address() as any).port;
  const supabaseIssuer = `http://127.0.0.1:${jwksPort}/auth/v1`;

  process.env.NODE_ENV = 'test';
  process.env.ROOM_TOKEN_SECRET = 'admin_cleanup_test_room_secret_key_32_bytes_plus';
  process.env.SUPABASE_URL = `http://127.0.0.1:${jwksPort}`;
  process.env.SUPABASE_JWKS_URL = `${supabaseIssuer}/.well-known/jwks.json`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  process.env.WATCH_PARTY_CLEANUP_JOB_SECRET = 'cron_cleanup_super_secret_token_32chars';
  process.env.INACTIVITY_EXPIRATION_MS = String(24 * 60 * 60 * 1000);
  process.env.HOST_RECONNECT_GRACE_MS = '2500';
  process.env.PARTICIPANT_RECONNECT_GRACE_MS = '2500';
  clearJwksCache();
  getEnvironment(true);

  const server: WatchPartyServerInstance = await createWatchPartyServer();
  const port = await server.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const openSockets: Socket[] = [];

  const adminToken = signEs256Jwt({
    privateKey,
    kid,
    iss: supabaseIssuer,
    sub: '11111111-1111-4111-8111-111111111111',
    email: 'victoradesina418@gmail.com',
    appMetadataRole: 'admin'
  });

  const nonAdminToken = signEs256Jwt({
    privateKey,
    kid,
    iss: supabaseIssuer,
    sub: '22222222-2222-4222-8222-222222222222',
    email: 'viewer@example.com'
  });

  const spoofedUnverifiedAdminEmailToken = signEs256Jwt({
    privateKey,
    kid,
    iss: supabaseIssuer,
    sub: '33333333-3333-4333-8333-333333333333',
    email: 'victoradesina418@gmail.com',
    emailVerified: false
  });

  t.after(async () => {
    openSockets.forEach((s) => s.disconnect());
    await server.shutdown();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    clearJwksCache();
    delete process.env.SUPABASE_JWKS_URL;
    delete process.env.SUPABASE_URL;
    delete process.env.WATCH_PARTY_CLEANUP_JOB_SECRET;
  });

  await t.test('1. Rejects unauthorized, unverified, and non-admin cleanup requests', async () => {
    const unauthList = await fetch(`${baseUrl}/api/admin/watch-parties`);
    assert.equal(unauthList.status, 401);

    const nonAdminCleanup = await fetch(`${baseUrl}/api/admin/watch-parties/cleanup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${nonAdminToken}`
      }
    });
    assert.equal(nonAdminCleanup.status, 403);

    const unverifiedAdminRes = await fetch(`${baseUrl}/api/admin/watch-parties`, {
      headers: { Authorization: `Bearer ${spoofedUnverifiedAdminEmailToken}` }
    });
    assert.equal(unverifiedAdminEmailTokenWasRejected(unverifiedAdminRes.status), true);

    const wrongCronSecret = await fetch(`${baseUrl}/api/admin/watch-parties/cleanup/cron`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cleanup-Secret': 'wrong_secret_value_123456'
      }
    });
    assert.equal(wrongCronSecret.status, 403);

    const validCronRes = await fetch(`${baseUrl}/api/admin/watch-parties/cleanup/cron`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cleanup-Secret': process.env.WATCH_PARTY_CLEANUP_JOB_SECRET!
      }
    });
    assert.equal(validCronRes.status, 200);
    const cronJson = (await validCronRes.json()) as any;
    assert.equal(cronJson.ok, true);
    assert.equal(cronJson.result.triggerSource, 'cron');
  });

  await t.test(
    '2. Heartbeats do NOT reset 24h inactivity clock; rooms < 24h stay alive; rooms >= 24h empty expire cleanly',
    async () => {
      const createRes = await fetch(`${baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partyName: 'Inactivity Lifecycle Room',
          privacy: 'public',
          host: { name: 'Room Owner', isGuest: true },
          content: { tmdbId: 155, type: 'movie', title: 'The Dark Knight' }
        })
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as any;
      const roomId = created.room.id;
      const roomCode = created.room.roomCode;

      const hostSock = await connectRoomSocket(baseUrl, roomId, created.sessionToken);
      openSockets.push(hostSock);

      const beforeHeartbeat = await server.roomStore.getById(roomId);
      assert.ok(beforeHeartbeat);
      const initialLastActivityAt = beforeHeartbeat.lastActivityAt;

      // Advance clock slightly and emit a background heartbeat
      await new Promise((r) => setTimeout(r, 25));
      const hbAck = await emitAck(hostSock, 'playback:command', {
        roomId,
        action: 'heartbeat',
        time: 120
      });
      assert.equal(hbAck.ok, true);

      const afterHeartbeat = await server.roomStore.getById(roomId);
      assert.ok(afterHeartbeat);
      assert.equal(
        afterHeartbeat.lastActivityAt,
        initialLastActivityAt,
        'Background heartbeat must NOT extend meaningful lastActivityAt'
      );
      assert.ok(
        afterHeartbeat.lastActiveAt > initialLastActivityAt,
        'Background heartbeat should update lastActiveAt presence timestamp'
      );

      // Host leaves explicitly -> 0 active participants remain
      const leaveAck = await emitAck(hostSock, 'room:leave', { roomId });
      assert.equal(leaveAck.ok, true);
      hostSock.disconnect();

      const emptyRoom = await server.roomStore.getById(roomId);
      assert.ok(emptyRoom);
      assert.equal(emptyRoom.participants.length, 0);

      // 23h 59m of inactivity: room MUST remain alive
      const almost24h = emptyRoom.lastActivityAt + 24 * 60 * 60 * 1000 - 60_000;
      const sweepBefore24h = await server.cleanupService.runDetailedSweep({ now: almost24h });
      assert.equal(sweepBefore24h.expiredCount, 0);
      assert.ok(await server.roomStore.getById(roomId));

      // 24h + 1m of inactivity with 0 participants: room MUST automatically expire and clean up
      const past24h = emptyRoom.lastActivityAt + 24 * 60 * 60 * 1000 + 60_000;
      const sweepAfter24h = await server.cleanupService.runDetailedSweep({ now: past24h });
      assert.equal(sweepAfter24h.expiredCount, 1);
      assert.ok(sweepAfter24h.expiredRoomIds.includes(roomId));
      assert.equal(await server.roomStore.getById(roomId), null);

      // Attempting to preview or join expired room surfaces EXPIRED status clearly (no silent redirect)
      const previewRes = await fetch(`${baseUrl}/api/rooms/${roomCode}/preview`);
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as any;
      assert.equal(previewJson.room.expired, true);
      assert.equal(previewJson.room.status, 'EXPIRED');

      const joinExpiredRes = await fetch(`${baseUrl}/api/rooms/${roomCode}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Late User', isGuest: true })
      });
      assert.equal(joinExpiredRes.status, 403);
      const joinExpiredJson = (await joinExpiredRes.json()) as any;
      assert.equal(joinExpiredJson.code, 'ENDED');
    }
  );

  await t.test(
    '3. Room with active participants is NEVER auto-expired even when playback is paused > 24h',
    async () => {
      const createRes = await fetch(`${baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partyName: 'Paused Movie With Active Viewers',
          privacy: 'private',
          host: { name: 'Active Host', isGuest: true },
          content: { tmdbId: 27205, type: 'movie', title: 'Inception' }
        })
      });
      const created = (await createRes.json()) as any;
      const roomId = created.room.id;

      const hostSock = await connectRoomSocket(baseUrl, roomId, created.sessionToken);
      openSockets.push(hostSock);

      const pauseAck = await emitAck(hostSock, 'playback:command', {
        roomId,
        action: 'pause',
        time: 540
      });
      assert.equal(pauseAck.ok, true);

      const roomInternal = await server.roomStore.getById(roomId);
      assert.ok(roomInternal);
      assert.equal(roomInternal.playbackState.playing, false);
      assert.equal(roomInternal.participants.length, 1);

      // Push simulated inactivity check 30 hours after lastActivityAt while extending live presence expiresAt
      const thirtyHoursLater = roomInternal.lastActivityAt + 30 * 60 * 60 * 1000;
      roomInternal.expiresAt = thirtyHoursLater + 3600_000;
      await server.roomStore.save(roomInternal);

      const sweep = await server.cleanupService.runDetailedSweep({ now: thirtyHoursLater });
      assert.equal(sweep.expiredCount, 0);
      assert.ok(await server.roomStore.getById(roomId), 'Paused room with active participant must survive');
    }
  );

  await t.test(
    '4. Admin dashboard API lists active/abandoned rooms, supports manual delete with live disconnect & audit logs',
    async () => {
      const createRes = await fetch(`${baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partyName: 'Admin Moderation Target Room',
          privacy: 'public',
          host: { name: 'Target Host', isGuest: true },
          content: { tmdbId: 603, type: 'movie', title: 'The Matrix' }
        })
      });
      const created = (await createRes.json()) as any;
      const roomId = created.room.id;
      const roomCode = created.room.roomCode;

      const hostSock = await connectRoomSocket(baseUrl, roomId, created.sessionToken);
      openSockets.push(hostSock);

      const listRes = await fetch(
        `${baseUrl}/api/admin/watch-parties?search=${encodeURIComponent(roomCode)}`,
        {
          headers: { Authorization: `Bearer ${adminToken}` }
        }
      );
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as any;
      assert.equal(listJson.rooms.length, 1);
      assert.equal(listJson.rooms[0].id, roomId);
      assert.equal(listJson.rooms[0].participantCount, 1);
      assert.equal(listJson.rooms[0].timeRemainingMs, null);

      const endedPromise = waitForEvent(hostSock, 'room:ended');
      const deleteRes = await fetch(`${baseUrl}/api/admin/watch-parties/${roomId}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`
        },
        body: JSON.stringify({ reason: 'Admin manual cleanup verification' })
      });
      assert.equal(deleteRes.status, 200);
      const deleteJson = (await deleteRes.json()) as any;
      assert.equal(deleteJson.deletedRoomId, roomId);
      assert.equal(deleteJson.participantsDisconnected, 1);

      const endedEvt = await endedPromise;
      assert.equal(endedEvt.roomId, roomId);
      assert.equal(await server.roomStore.getById(roomId), null);

      const logsRes = await fetch(`${baseUrl}/api/admin/watch-parties/cleanup-logs?limit=20`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(logsRes.status, 200);
      const logsJson = (await logsRes.json()) as any;
      const manualLog = logsJson.logs.find(
        (entry: any) => entry.partyId === roomId && entry.action === 'manual_delete'
      );
      assert.ok(manualLog);
      assert.equal(manualLog.status, 'success');
      assert.equal(manualLog.triggeredByEmail, 'victoradesina418@gmail.com');
    }
  );

  await t.test('5. Cleanup worker retries transient failures safely and handles concurrent runs idempotently', async () => {
    let deleteAttempts = 0;
    const baseStore = new InMemoryRoomStore();
    const flakyStore = {
      mode: baseStore.mode,
      getById: (id: string) => baseStore.getById(id),
      getByCodeOrId: (c: string) => baseStore.getByCodeOrId(c),
      save: (r: WatchPartyRoomInternal) => baseStore.save(r),
      listAll: () => baseStore.listAll(),
      listPublic: () => baseStore.listPublic(),
      close: () => baseStore.close(),
      async delete(roomId: string) {
        deleteAttempts += 1;
        if (deleteAttempts <= 2) {
          throw new Error('Simulated transient storage failure');
        }
        await new Promise((r) => setTimeout(r, 25));
        return baseStore.delete(roomId);
      }
    };

    const now = Date.now();
    const oldRoom: WatchPartyRoomInternal = {
      id: 'retry-test-room-1',
      roomCode: 'RETRY1',
      partyName: 'Retry & Concurrency Room',
      hostId: 'host-1',
      hostProfileId: 'host-1',
      hostName: 'Retry Host',
      content: { id: 100, tmdbId: 100, type: 'movie', title: 'Lock, Stock' },
      privacy: 'private',
      status: 'OPEN',
      settings: {
        allowLateJoin: true,
        lockWhenStarted: false,
        voiceAvailable: true,
        videoAvailable: true,
        chatAvailable: true,
        publicDiscovery: false,
        customCode: 'RETRY1',
        customLink: '/watch-party/RETRY1',
        defaultServer: 'cinesrc',
        permissions: {
          globalMicAllowed: true,
          globalCameraAllowed: true,
          hostApprovalRequired: false,
          followersCanControlPlayback: false
        },
        maxParticipants: 25,
        queue: []
      },
      participants: [],
      waitingRoom: [],
      bannedIds: [],
      playbackState: {
        playing: false,
        currentTime: 0,
        duration: 0,
        playbackRate: 1,
        updatedAt: now - 25 * 3600_000,
        serverUpdatedAt: now - 25 * 3600_000,
        updatedBy: 'Retry Host',
        updatedById: 'host-1',
        revision: 1,
        commandId: 'cmd_1',
        providerId: 'cinesrc',
        selectedServer: 'cinesrc'
      },
      chat: [],
      activityLog: [],
      selectedServer: 'cinesrc',
      createdAt: new Date(now - 25 * 3600_000).toISOString(),
      updatedAt: new Date(now - 25 * 3600_000).toISOString(),
      lastActivityAt: now - 25 * 3600_000,
      lastActiveAt: now - 25 * 3600_000,
      emptySince: now - 25 * 3600_000,
      expiresAt: now + 3600_000
    };

    await flakyStore.save(oldRoom);
    const cleanupWorker = new CleanupService(flakyStore, undefined, { retryDelayMs: 5 });

    // Concurrent execution with 2 transient failures -> 1st caller retries twice & removes once, 2nd & 3rd coalesce idempotently
    const [r1, r2, r3] = await Promise.all([
      cleanupWorker.runDetailedSweep({ now, maxRetriesOverride: 4 }),
      cleanupWorker.runDetailedSweep({ now, maxRetriesOverride: 4 }),
      cleanupWorker.runDetailedSweep({ now, maxRetriesOverride: 4 })
    ]);

    const totalExpired = r1.expiredCount + r2.expiredCount + r3.expiredCount;
    assert.equal(totalExpired, 1, 'Concurrent sweeps must remove inactive room exactly once');
    assert.equal(r1.retriedCount, 2, 'Should have retried the 2 transient store failures');
    assert.equal(r2.skippedConcurrent, true);
    assert.equal(r3.skippedConcurrent, true);
    assert.equal(await flakyStore.getById('retry-test-room-1'), null);

    // Exhausted retries logs failure cleanly without crashing
    const alwaysFailStore = new InMemoryRoomStore();
    alwaysFailStore.delete = async () => {
      throw new Error('Permanent store outage');
    };
    await alwaysFailStore.save({ ...oldRoom, id: 'perm-fail-room' });
    const failingWorker = new CleanupService(alwaysFailStore, undefined, { retryDelayMs: 1 });
    const failRun = await failingWorker.runDetailedSweep({ now, maxRetriesOverride: 2 });
    assert.equal(failRun.ok, false);
    assert.equal(failRun.failedCount, 1);
    assert.equal(failRun.retriedCount, 1);
    const failLogs = await failingWorker.getCleanupLogs(10);
    assert.equal(failLogs[0].action, 'retry_failed');
    assert.equal(failLogs[0].status, 'failed');
  });
});

function unverifiedAdminEmailTokenWasRejected(status: number): boolean {
  return status === 401 || status === 403;
}
