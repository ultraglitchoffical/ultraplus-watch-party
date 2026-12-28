import test from 'node:test';
import assert from 'node:assert/strict';
import { io as createSocketClient, Socket } from 'socket.io-client';
import { createWatchPartyServer, WatchPartyServerInstance } from '../src/app.js';
import { getEnvironment } from '../src/config/environment.js';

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

function emitAck<T = any>(socket: Socket, eventName: string, payload: unknown): Promise<{ ok: boolean; error?: string; data?: T }> {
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

test('ULTRA+ Watch Party Backend Full Integration Suite', async (t) => {
  process.env.HOST_RECONNECT_GRACE_MS = '2500';
  process.env.PARTICIPANT_RECONNECT_GRACE_MS = '2500';
  process.env.ROOM_TOKEN_SECRET = 'test_secret_key_for_unit_integration_verification_32_bytes';
  process.env.TURN_URLS = 'turn:turn.example.com:3478';
  process.env.TURN_SHARED_SECRET = 'turn_hmac_secret_test';
  getEnvironment(true);

  const server: WatchPartyServerInstance = await createWatchPartyServer();
  const port = await server.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const openSockets: Socket[] = [];

  t.after(async () => {
    openSockets.forEach((s) => s.disconnect());
    await server.shutdown();
  });

  await t.test('1. Health, Provider Registry & Dynamic ICE/TURN Endpoints', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as any;
    assert.equal(health.status, 'ok');
    assert.equal(health.service, 'ultra-watch-party-server');
    assert.equal(health.roomTokenSecret, undefined);

    const provRes = await fetch(`${baseUrl}/api/providers`);
    assert.equal(provRes.status, 200);
    const provData = (await provRes.json()) as any;
    const cinesrc = provData.providers.find((p: any) => p.id === 'cinesrc');
    const vidzen = provData.providers.find((p: any) => p.id === 'vidzen');
    const cinezo = provData.providers.find((p: any) => p.id === 'cinezo');
    assert.equal(provData.providers[0].id, 'cinesrc');
    assert.equal(cinesrc.supportsWatchPartySync, true);
    assert.equal(cinesrc.supportsEpisodeTransitions, true);
    assert.equal(vidzen.supportsWatchPartySync, true);
    assert.equal(cinezo.supportsWatchPartySync, false);

    const iceRes = await fetch(`${baseUrl}/api/ice-servers?participantId=guest_abc`);
    assert.equal(iceRes.status, 200);
    const ice = (await iceRes.json()) as any;
    assert.equal(ice.hasTurn, true);
    assert.ok(Array.isArray(ice.iceServers) && ice.iceServers.length >= 2);
  });

  await t.test('2. Guest room creation, public directory isolation, and private password enforcement', async () => {
    const pubRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Public Sci-Fi Night',
        privacy: 'public',
        server: 'vidzen',
        host: { name: 'Guest Host Alice', isGuest: true, maxAgeBand: '16+' },
        content: { tmdbId: 157336, type: 'movie', title: 'Interstellar', year: 2014 }
      })
    });
    assert.equal(pubRes.status, 201);
    const pubData = (await pubRes.json()) as any;
    assert.equal(pubData.room.selectedServer, 'vidzen');
    assert.match(pubData.room.roomCode, /^WP-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
    assert.ok(pubData.sessionToken.startsWith('wp_tok_v1.'));

    const privRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Secret Cinema',
        privacy: 'private',
        password: 'cinema-pass-99',
        server: 'moviesapi',
        host: { name: 'Private Host', isGuest: true },
        content: { tmdbId: 603, type: 'movie', title: 'The Matrix', year: 1999 }
      })
    });
    assert.equal(privRes.status, 201);
    const privData = (await privRes.json()) as any;
    assert.equal(privData.room.hasPassword, true);

    // Public list exposes ONLY public room
    const listRes = await fetch(`${baseUrl}/api/rooms`);
    const listJson = (await listRes.json()) as any;
    assert.equal(listJson.rooms.some((r: any) => r.id === pubData.room.id), true);
    assert.equal(listJson.rooms.some((r: any) => r.id === privData.room.id), false);

    // Joining private passworded room without password fails 401
    const noPass = await fetch(`${baseUrl}/api/rooms/${privData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Guest Bob', isGuest: true })
    });
    assert.equal(noPass.status, 401);

    const wrongPass = await fetch(`${baseUrl}/api/rooms/${privData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Guest Bob', isGuest: true, password: 'wrong' })
    });
    assert.equal(wrongPass.status, 401);

    const okPass = await fetch(`${baseUrl}/api/rooms/${privData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Guest Bob', isGuest: true, password: 'cinema-pass-99' })
    });
    assert.equal(okPass.status, 200);
    const bobJoin = (await okPass.json()) as any;
    assert.equal(bobJoin.status, 'joined');
  });

  await t.test('3. Guest-to-Guest Playback Sync, Chat, Queue, Moderation & WebRTC Room Isolation', async () => {
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Room One Sync',
        privacy: 'public',
        server: 'vidzen',
        maxParticipants: 3,
        host: { name: 'Host Mia', isGuest: true, maxAgeBand: '18+' },
        content: { tmdbId: 27205, type: 'movie', title: 'Inception', year: 2010 }
      })
    });
    const hostCreated = (await createRes.json()) as any;
    const room1Id = hostCreated.room.id;
    const room1Code = hostCreated.room.roomCode;

    // Create a second isolated room for cross-room WebRTC isolation verification
    const room2Res = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Isolated Room Two',
        privacy: 'private',
        server: 'vidzen',
        host: { name: 'Room2 Host', isGuest: true },
        content: { tmdbId: 550, type: 'movie', title: 'Fight Club', year: 1999 }
      })
    });
    const room2Created = (await room2Res.json()) as any;

    const guestJoinRes = await fetch(`${baseUrl}/api/rooms/${room1Code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Guest Leo', isGuest: true, maxAgeBand: '13+' })
    });
    const guestJoined = (await guestJoinRes.json()) as any;
    assert.equal(guestJoined.status, 'joined');
    // Room age ceiling intersects 18+ and 13+ -> 13+
    assert.equal(guestJoined.room.effectiveMaxAgeBand, '13+');

    const hostSocket = await connectRoomSocket(baseUrl, room1Id, hostCreated.sessionToken);
    const guestSocket = await connectRoomSocket(baseUrl, room1Id, guestJoined.sessionToken);
    const outsiderSocket = await connectRoomSocket(
      baseUrl,
      room2Created.room.id,
      room2Created.sessionToken
    );
    openSockets.push(hostSocket, guestSocket, outsiderSocket);

    // Unauthorized guest cannot control playback when followersCanControlPlayback=false
    const deniedPlay = await emitAck(guestSocket, 'playback:command', {
      roomId: room1Id,
      action: 'play',
      time: 42
    });
    assert.equal(deniedPlay.ok, false);

    // Host sends play command -> guest receives authoritative playback sync event
    const guestSyncPromise = waitForEvent(guestSocket, 'room:playback_sync');
    const hostPlay = await emitAck(hostSocket, 'playback:command', {
      roomId: room1Id,
      action: 'play',
      time: 125.5
    });
    assert.equal(hostPlay.ok, true);
    const syncedEvent = await guestSyncPromise;
    assert.equal(syncedEvent.action, 'play');
    assert.equal(syncedEvent.time, 125.5);
    assert.equal(syncedEvent.senderId, hostCreated.participant.id);
    assert.ok(syncedEvent.revision >= 2);

    // Chat message delivery
    const chatPromise = waitForEvent(guestSocket, 'room:chat_message');
    const chatAck = await emitAck(hostSocket, 'chat:send', {
      roomId: room1Id,
      message: 'Welcome everyone!',
      isSpoiler: true
    });
    assert.equal(chatAck.ok, true);
    const chatMsg = await chatPromise;
    assert.equal(chatMsg.message, 'Welcome everyone!');
    assert.equal(chatMsg.isSpoiler, true);

    // Directed WebRTC offer works within room1, rejects cross-room target in room2
    const crossRoomOffer = await emitAck(hostSocket, 'webrtc:offer', {
      roomId: room1Id,
      targetParticipantId: room2Created.participant.id,
      sdp: { type: 'offer', sdp: 'fake-sdp' }
    });
    assert.equal(crossRoomOffer.ok, false);

    const peerOfferPromise = waitForEvent(guestSocket, 'webrtc:offer');
    const sameRoomOffer = await emitAck(hostSocket, 'webrtc:offer', {
      roomId: room1Id,
      targetParticipantId: guestJoined.participant.id,
      sdp: { type: 'offer', sdp: 'v=0\r\n...' }
    });
    assert.equal(sameRoomOffer.ok, true);
    const receivedOffer = await peerOfferPromise;
    assert.equal(receivedOffer.fromParticipantId, hostCreated.participant.id);

    // Queue add + host play_next switches room content
    const addQueue = await emitAck(guestSocket, 'queue:action', {
      roomId: room1Id,
      action: 'add',
      item: { tmdbId: 155, type: 'movie', title: 'The Dark Knight', year: 2008 }
    });
    assert.equal(addQueue.ok, true);
    const qId = (addQueue.data as any).settings.queue[0].id;
    const playNextAck = await emitAck(hostSocket, 'queue:action', {
      roomId: room1Id,
      action: 'play_next',
      queueItemId: qId
    });
    assert.equal(playNextAck.ok, true);
    assert.equal((playNextAck.data as any).content.title, 'The Dark Knight');

    // Deterministic Host Transfer on explicit host departure
    const hostChangedPromise = waitForEvent(guestSocket, 'room:host_changed');
    await emitAck(hostSocket, 'room:leave', { roomId: room1Id });
    const hostChanged = await hostChangedPromise;
    assert.equal(hostChanged.newHostId, guestJoined.participant.id);

    // Promoted guest (now host) ends the room
    const endedPromise = waitForEvent(guestSocket, 'room:ended');
    const endAck = await emitAck(guestSocket, 'room:end', { roomId: room1Id });
    assert.equal(endAck.ok, true);
    await endedPromise;

    // Subsequent joins rejected with 403 ENDED
    const postEndJoin = await fetch(`${baseUrl}/api/rooms/${room1Code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Latecomer', isGuest: true })
    });
    assert.equal(postEndJoin.status, 403);
  });

  await t.test('4. Waiting room approval, kick/ban, and cleanup sweeper', async () => {
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Moderated Theater',
        privacy: 'private',
        hostApprovalRequired: true,
        host: { name: 'Mod Host', isGuest: true },
        content: { tmdbId: 1396, type: 'tv', title: 'Breaking Bad', seasonNumber: 1, episodeNumber: 1 }
      })
    });
    const hostData = (await createRes.json()) as any;
    assert.equal(hostData.room.selectedServer, 'cinesrc');
    assert.equal(hostData.room.playbackState.providerId, 'cinesrc');
    const roomId = hostData.room.id;

    const guestRes = await fetch(`${baseUrl}/api/rooms/${hostData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Waiting Guest', isGuest: true })
    });
    const guestData = (await guestRes.json()) as any;
    assert.equal(guestData.status, 'waiting_approval');

    const hostSock = await connectRoomSocket(baseUrl, roomId, hostData.sessionToken);
    const waitSock = await connectRoomSocket(baseUrl, roomId, guestData.sessionToken);
    openSockets.push(hostSock, waitSock);

    const admittedPromise = waitForEvent(waitSock, 'room:admitted');
    const admitAck = await emitAck(hostSock, 'room:admit', {
      roomId,
      targetParticipantId: guestData.participant.id
    });
    assert.equal(admitAck.ok, true);
    await admittedPromise;

    // CineSRC TV episode_change: unauthorized viewer blocked, host broadcasts new episode & updates late-joiner state
    const deniedEp = await emitAck(waitSock, 'playback:command', {
      roomId,
      action: 'episode_change',
      seasonNumber: 2,
      episodeNumber: 4,
      time: 0
    });
    assert.equal(deniedEp.ok, false);

    const epSyncPromise = waitForEvent(waitSock, 'room:playback_sync');
    const hostEpAck = await emitAck(hostSock, 'playback:command', {
      roomId,
      action: 'episode_change',
      seasonNumber: 2,
      episodeNumber: 4,
      time: 0
    });
    assert.equal(hostEpAck.ok, true);
    const epSyncEvent = await epSyncPromise;
    assert.equal(epSyncEvent.action, 'episode_change');
    assert.equal(epSyncEvent.seasonNumber, 2);
    assert.equal(epSyncEvent.episodeNumber, 4);
    assert.equal(epSyncEvent.time, 0);

    const roomAfterEp = await server.roomStore.getById(roomId);
    assert.equal(roomAfterEp?.playbackState.seasonNumber, 2);
    assert.equal(roomAfterEp?.playbackState.episodeNumber, 4);
    assert.equal(roomAfterEp?.selectedServer, 'cinesrc');

    const kickedPromise = waitForEvent(waitSock, 'room:participant_kicked');
    const kickAck = await emitAck(hostSock, 'room:kick', {
      roomId,
      targetParticipantId: guestData.participant.id
    });
    assert.equal(kickAck.ok, true);
    await kickedPromise;

    // Banned guest cannot rejoin
    const rejoinBanned = await fetch(`${baseUrl}/api/rooms/${hostData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        participantId: guestData.participant.id,
        name: 'Waiting Guest',
        isGuest: true
      })
    });
    assert.equal(rejoinBanned.status, 403);

    // Leave the room before simulating expiry: occupied rooms must be protected.
    const hostLeaveAck = await emitAck(hostSock, 'room:leave', { roomId });
    assert.equal(hostLeaveAck.ok, true);
    hostSock.disconnect();

    // Cleanup sweep removes expired empty rooms
    const roomInternal = await server.roomStore.getById(roomId);
    assert.ok(roomInternal);
    roomInternal.expiresAt = Date.now() - 1000;
    await server.roomStore.save(roomInternal);
    const pruned = await server.cleanupService.runSweep(Date.now());
    assert.ok(pruned >= 1);
    const afterPrune = await server.roomStore.getById(roomId);
    assert.equal(afterPrune, null);
  });

  await t.test('5. Host disconnect grace timer promotion, follower delegation & 100-msg chat ring buffer', async () => {
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Grace & Ring Buffer Room',
        privacy: 'private',
        followersCanControlPlayback: true,
        host: { name: 'Initial Host', isGuest: true },
        content: { tmdbId: 603, type: 'movie', title: 'The Matrix' }
      })
    });
    const hostData = (await createRes.json()) as any;
    const roomId = hostData.room.id;

    const p1Res = await fetch(`${baseUrl}/api/rooms/${hostData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Earliest Guest', isGuest: true })
    });
    const p1 = (await p1Res.json()) as any;

    const hostSock = await connectRoomSocket(baseUrl, roomId, hostData.sessionToken);
    const p1Sock = await connectRoomSocket(baseUrl, roomId, p1.sessionToken);
    openSockets.push(p1Sock);

    // Delegated follower playback command succeeds when followersCanControlPlayback=true
    const p1PlayAck = await emitAck(p1Sock, 'playback:command', {
      roomId,
      action: 'play',
      time: 88
    });
    assert.equal(p1PlayAck.ok, true);

    // Ring buffer truncates at 100 messages even if > 105 appended
    for (let i = 0; i < 105; i++) {
      await server.roomService.appendChatMessage(roomId, p1.participant.id, `Msg #${i}`);
    }
    const roomAfterChat = await server.roomStore.getById(roomId);
    assert.equal(roomAfterChat?.chat.length, 100);
    assert.equal(roomAfterChat?.chat[99].message, 'Msg #104');

    // Host drops socket abruptly -> grace timer expires after 2500ms -> Earliest Guest becomes host
    const hostChangedPromise = waitForEvent(p1Sock, 'room:host_changed', 5000);
    hostSock.disconnect();
    const promoted = await hostChangedPromise;
    assert.equal(promoted.reason, 'host_disconnected_grace_expired');
    assert.equal(promoted.newHostId, p1.participant.id);
  });

  await t.test('6. Root status route & Railway production CORS allowlist for ultraplus.ai.studio', async () => {
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const rootJson = (await rootRes.json()) as any;
    assert.equal(rootJson.status, 'ok');
    assert.equal(rootJson.health, '/health');

    const { isOriginAllowed } = await import('../src/config/environment.js');
    const prevNodeEnv = process.env.NODE_ENV;
    const prevOrigins = process.env.FRONTEND_ORIGINS;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.FRONTEND_ORIGINS;
      const defaultProdEnv = getEnvironment(true);
      assert.equal(isOriginAllowed('https://ultraplus.ai.studio', defaultProdEnv), true);
      assert.equal(isOriginAllowed('https://evil.example.com', defaultProdEnv), false);

      process.env.FRONTEND_ORIGINS = 'https://ultraplus.ai.studio,https://*.run.app';
      const multiLabelEnv = getEnvironment(true);
      assert.equal(isOriginAllowed('https://ultraplus.ai.studio', multiLabelEnv), true);
      assert.equal(
        isOriginAllowed('https://ais-dev-example123.europe-west2.run.app', multiLabelEnv),
        true
      );
      assert.equal(isOriginAllowed('https://untrusted.com', multiLabelEnv), false);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevOrigins === undefined) {
        delete process.env.FRONTEND_ORIGINS;
      } else {
        process.env.FRONTEND_ORIGINS = prevOrigins;
      }
      getEnvironment(true);
    }
  });

  await t.test('7. Watch Party 2.0: 1000-person capacity, concurrent join lock, avatar validation & directory summary', async () => {
    const validPresetAvatar = 'preset:cobalt';
    const validRasterAvatar =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const dangerousSvgAvatar = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIj48L3N2Zz4=';

    // 1. Create room with 1,000 capacity + preset host avatar + verify sanitization blocks SVG XSS
    const create1kRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Mega Arena Premiere 1000',
        privacy: 'public',
        maxParticipants: 1000,
        server: 'vidzen',
        host: {
          name: 'Arena Host',
          isGuest: true,
          avatar: validPresetAvatar
        },
        content: { tmdbId: 27205, type: 'movie', title: 'Inception' }
      })
    });
    assert.equal(create1kRes.status, 201);
    const arenaData = (await create1kRes.json()) as any;
    assert.equal(arenaData.room.settings.maxParticipants, 1000);
    assert.equal(arenaData.room.participantCount, 1);
    assert.equal(arenaData.participant.avatar, validPresetAvatar);

    // SVG avatar silently stripped to undefined
    const joinSvgRes = await fetch(`${baseUrl}/api/rooms/${arenaData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'XSS Tester',
        isGuest: true,
        avatar: dangerousSvgAvatar
      })
    });
    assert.equal(joinSvgRes.status, 200);
    const svgJoined = (await joinSvgRes.json()) as any;
    assert.equal(svgJoined.participant.avatar, undefined);

    // Valid raster base64 avatar preserved
    const joinRasterRes = await fetch(`${baseUrl}/api/rooms/${arenaData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Raster Avatar Guest',
        isGuest: true,
        avatar: validRasterAvatar
      })
    });
    assert.equal(joinRasterRes.status, 200);
    const rasterJoined = (await joinRasterRes.json()) as any;
    assert.equal(rasterJoined.participant.avatar, validRasterAvatar);
    assert.equal(rasterJoined.room.participantCount, 3);

    // Real-time public directory summary reflects actual public rooms + active viewers
    const dirRes = await fetch(`${baseUrl}/api/rooms`);
    assert.equal(dirRes.status, 200);
    const dirJson = (await dirRes.json()) as any;
    assert.ok(dirJson.summary);
    assert.ok(dirJson.summary.totalRoomsOnline >= 1);
    assert.ok(dirJson.summary.totalPeopleWatching >= 3);
    const arenaSummary = dirJson.rooms.find((r: any) => r.id === arenaData.room.id);
    assert.equal(arenaSummary.maxParticipants, 1000);
    assert.equal(arenaSummary.participantCount, 3);

    // Unauthenticated caller cannot spoof an existing authenticated member identity
    const roomInternal = await server.roomStore.getById(arenaData.room.id);
    assert.ok(roomInternal);
    roomInternal.participants.push({
      id: 'auth_real_member_1',
      profileId: 'profile_real_1',
      name: 'Verified ULTRA Member',
      role: 'participant',
      isHost: false,
      isGuest: false,
      joinedAt: new Date().toISOString(),
      lastSeenAt: Date.now(),
      status: 'connected',
      isMuted: true,
      isCameraOn: false,
      micAllowedByHost: true,
      cameraAllowedByHost: true
    });
    await server.roomStore.save(roomInternal);

    const spoofRes = await fetch(`${baseUrl}/api/rooms/${arenaData.room.roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        participantId: 'auth_real_member_1',
        name: 'Impostor',
        isGuest: true
      })
    });
    assert.equal(spoofRes.status, 200);
    const spoofJson = (await spoofRes.json()) as any;
    assert.ok(spoofJson.participant.id.startsWith('guest_'));
    const untouchedMember = spoofJson.room.participants.find((p: any) => p.id === 'auth_real_member_1');
    assert.equal(untouchedMember.name, 'Verified ULTRA Member');
    assert.equal(untouchedMember.isGuest, false);

    // Atomic concurrency capacity check: maxParticipants=2, 1 host already inside -> 2 simultaneous joins
    const tightRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Two Seat Screening',
        privacy: 'private',
        maxParticipants: 2,
        host: { name: 'Tight Host', isGuest: true },
        content: { tmdbId: 603, type: 'movie', title: 'The Matrix' }
      })
    });
    assert.equal(tightRes.status, 201);
    const tightData = (await tightRes.json()) as any;

    const [racerA, racerB] = await Promise.all([
      fetch(`${baseUrl}/api/rooms/${tightData.room.roomCode}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Racer A', isGuest: true })
      }),
      fetch(`${baseUrl}/api/rooms/${tightData.room.roomCode}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Racer B', isGuest: true })
      })
    ]);
    const statuses = [racerA.status, racerB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 403]);

    // Screen sharing flag propagation via webrtc:media_state
    const arenaHostSock = await connectRoomSocket(baseUrl, arenaData.room.id, arenaData.sessionToken);
    const arenaGuestSock = await connectRoomSocket(baseUrl, arenaData.room.id, rasterJoined.sessionToken);
    openSockets.push(arenaHostSock, arenaGuestSock);

    const mediaStatePromise = waitForEvent(arenaGuestSock, 'webrtc:media_state');
    const mediaAck = await emitAck(arenaHostSock, 'webrtc:media_state', {
      roomId: arenaData.room.id,
      isMuted: false,
      isCameraOn: true,
      isScreenSharing: true,
      isSpeaking: true
    });
    assert.equal(mediaAck.ok, true);
    const mediaPayload = await mediaStatePromise;
    assert.equal(mediaPayload.participantId, arenaData.participant.id);
    assert.equal(mediaPayload.isScreenSharing, true);
    assert.equal(mediaPayload.isCameraOn, true);
  });

  await t.test('8. CineSRC Primary Sync Contract, 1000 Default Capacity, Dedup, Late Join, Reconnect & Env Toggles', async () => {
    const {
      isTrustedCineSRCOrigin,
      buildCineSRCEmbedUrl
    } = await import('../src/services/playback/cinesrcProtocol.js');

    assert.equal(isTrustedCineSRCOrigin('https://cinesrc.st'), true);
    assert.equal(isTrustedCineSRCOrigin('https://www.cinesrc.st'), false);
    assert.equal(isTrustedCineSRCOrigin('https://evil.example.com'), false);
    assert.ok(buildCineSRCEmbedUrl({ tmdbId: 157336, type: 'movie' }).startsWith('https://cinesrc.st/embed/movie/157336'));
    assert.ok(buildCineSRCEmbedUrl({ tmdbId: 1396, type: 'tv', seasonNumber: 2, episodeNumber: 3 }).startsWith('https://cinesrc.st/embed/tv/1396?s=2&e=3'));

    // /api/providers metadata & CineSRC primary status
    const provRes = await fetch(`${baseUrl}/api/providers`);
    assert.equal(provRes.status, 200);
    const provData = (await provRes.json()) as any;
    assert.equal(provData.defaultProvider, 'cinesrc');
    assert.equal(provData.cinesrcWatchPartySync, true);
    assert.equal(provData.maxParticipants, 1000);
    const cinesrc = provData.providers.find((p: any) => p.id === 'cinesrc');
    const vidzen = provData.providers.find((p: any) => p.id === 'vidzen');
    assert.equal(cinesrc.supportsWatchPartySync, true);
    assert.equal(cinesrc.role, 'primary');
    assert.equal(cinesrc.isDefault, true);
    assert.equal(cinesrc.trustedOrigin, 'https://cinesrc.st');
    assert.equal(cinesrc.verificationStatus, 'adapter_implemented_external_unverified');
    assert.equal(vidzen.supportsWatchPartySync, true);
    assert.equal(vidzen.role, 'fallback');

    // Newly created room omitting both server and maxParticipants defaults to cinesrc and 1000
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'CineSRC Default 1000 Room',
        privacy: 'public',
        host: { name: 'Host Clara', isGuest: true },
        content: { tmdbId: 1396, type: 'tv', title: 'Breaking Bad' }
      })
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    assert.equal(created.room.selectedServer, 'cinesrc');
    assert.equal(created.room.playbackState.providerId, 'cinesrc');
    assert.equal(created.room.settings.maxParticipants, 1000);

    const roomId = created.room.id;
    const roomCode = created.room.roomCode;

    // Guest A joins
    const guestARes = await fetch(`${baseUrl}/api/rooms/${roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Viewer A', isGuest: true })
    });
    const guestA = (await guestARes.json()) as any;
    const hostSock = await connectRoomSocket(baseUrl, roomId, created.sessionToken);
    const guestASock = await connectRoomSocket(baseUrl, roomId, guestA.sessionToken);
    openSockets.push(hostSock, guestASock);

    // Play + duration broadcast
    const playSyncPromise = waitForEvent(guestASock, 'room:playback_sync');
    const playAck = await emitAck(hostSock, 'playback:command', {
      roomId,
      action: 'play',
      time: 95,
      duration: 2850,
      commandId: 'cmd_unique_play_1'
    });
    assert.equal(playAck.ok, true);
    const playEvt = await playSyncPromise;
    assert.equal(playEvt.action, 'play');
    assert.equal(playEvt.time, 95);
    assert.equal(playEvt.duration, 2850);
    const revAfterPlay = playEvt.revision;

    // Duplicate commandId must be deduplicated (no revision bump, no rebroadcast)
    let rebroadcastCount = 0;
    const onDuplicate = () => { rebroadcastCount += 1; };
    guestASock.on('room:playback_sync', onDuplicate);
    const dupAck = await emitAck(hostSock, 'playback:command', {
      roomId,
      action: 'play',
      time: 95,
      duration: 2850,
      commandId: 'cmd_unique_play_1'
    });
    assert.equal(dupAck.ok, true);
    assert.equal((dupAck.data as any).revision, revAfterPlay);
    await new Promise((r) => setTimeout(r, 150));
    guestASock.off('room:playback_sync', onDuplicate);
    assert.equal(rebroadcastCount, 0, 'Duplicate commandId must not rebroadcast');

    // Seek + pause
    const seekPromise = waitForEvent(guestASock, 'room:playback_sync');
    await emitAck(hostSock, 'playback:command', { roomId, action: 'seek', time: 420, commandId: 'cmd_seek_1' });
    const seekEvt = await seekPromise;
    assert.equal(seekEvt.action, 'seek');
    assert.equal(seekEvt.time, 420);

    const pausePromise = waitForEvent(guestASock, 'room:playback_sync');
    await emitAck(hostSock, 'playback:command', { roomId, action: 'pause', time: 420, commandId: 'cmd_pause_1' });
    const pauseEvt = await pausePromise;
    assert.equal(pauseEvt.action, 'pause');
    assert.equal(pauseEvt.playbackState.playing, false);

    // Late joiner receives exact room playback state & provider
    const lateRes = await fetch(`${baseUrl}/api/rooms/${roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Late Joiner', isGuest: true })
    });
    const lateData = (await lateRes.json()) as any;
    assert.equal(lateData.room.selectedServer, 'cinesrc');
    assert.equal(lateData.room.playbackState.currentTime, 420);
    assert.equal(lateData.room.playbackState.duration, 2850);
    assert.equal(lateData.room.playbackState.playing, false);

    // TV episode transition resets stale previous-episode duration cleanly
    const epPromise = waitForEvent(guestASock, 'room:playback_sync');
    await emitAck(hostSock, 'playback:command', {
      roomId,
      action: 'episode_change',
      seasonNumber: 1,
      episodeNumber: 2,
      time: 0,
      commandId: 'cmd_ep_2'
    });
    const epEvt = await epPromise;
    assert.equal(epEvt.seasonNumber, 1);
    assert.equal(epEvt.episodeNumber, 2);
    assert.equal(epEvt.duration, 0);

    // Reconnect snapshot reflects new episode & provider
    guestASock.disconnect();
    const reconnectedSock = await connectRoomSocket(baseUrl, roomId, guestA.sessionToken);
    openSockets.push(reconnectedSock);
    const rehydrated = await server.roomStore.getById(roomId);
    assert.equal(rehydrated?.playbackState.seasonNumber, 1);
    assert.equal(rehydrated?.playbackState.episodeNumber, 2);
    assert.equal(rehydrated?.selectedServer, 'cinesrc');

    // Env toggle tests: CINESRC_WATCH_PARTY_SYNC=false falls back to VidZen; MAX_PARTICIPANTS is honored
    const prevFlag = process.env.CINESRC_WATCH_PARTY_SYNC;
    const prevMax = process.env.MAX_PARTICIPANTS;
    try {
      process.env.CINESRC_WATCH_PARTY_SYNC = 'false';
      process.env.MAX_PARTICIPANTS = '500';
      const toggledEnv = getEnvironment(true);
      assert.equal(toggledEnv.cinesrcWatchPartySync, false);
      assert.equal(toggledEnv.maxRoomCapacity, 500);

      const fallbackProvRes = await fetch(`${baseUrl}/api/providers`);
      const fallbackProvData = (await fallbackProvRes.json()) as any;
      assert.equal(fallbackProvData.defaultProvider, 'vidzen');
      assert.equal(fallbackProvData.cinesrcWatchPartySync, false);
      assert.equal(fallbackProvData.maxParticipants, 500);
      assert.equal(fallbackProvData.providers.find((p: any) => p.id === 'cinesrc').supportsWatchPartySync, false);

      const fallbackRoomRes = await fetch(`${baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partyName: 'Fallback Room',
          privacy: 'private',
          host: { name: 'Fallback Host', isGuest: true },
          content: { tmdbId: 603, type: 'movie', title: 'The Matrix' }
        })
      });
      const fallbackRoom = (await fallbackRoomRes.json()) as any;
      assert.equal(fallbackRoom.room.selectedServer, 'vidzen');
      assert.equal(fallbackRoom.room.settings.maxParticipants, 500);
    } finally {
      if (prevFlag === undefined) delete process.env.CINESRC_WATCH_PARTY_SYNC;
      else process.env.CINESRC_WATCH_PARTY_SYNC = prevFlag;
      if (prevMax === undefined) delete process.env.MAX_PARTICIPANTS;
      else process.env.MAX_PARTICIPANTS = prevMax;
      getEnvironment(true);
    }
  });

  await t.test('9. Watch Party 2.0: custom emoji chat tokens, reply refs, room theme & soundboard permissions/cooldown', async () => {
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'WP 2.0 Lounge',
        privacy: 'private',
        host: { name: 'Lounge Host', isGuest: true },
        content: { tmdbId: 27205, type: 'movie', title: 'Inception' }
      })
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    const roomId = created.room.id;
    const roomCode = created.room.roomCode;

    const guestRes = await fetch(`${baseUrl}/api/rooms/${roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Lounge Guest', isGuest: true })
    });
    assert.equal(guestRes.status, 200);
    const guest = (await guestRes.json()) as any;

    const hostSock = await connectRoomSocket(baseUrl, roomId, created.sessionToken);
    const guestSock = await connectRoomSocket(baseUrl, roomId, guest.sessionToken);
    openSockets.push(hostSock, guestSock);

    // 1. Chat 2.0 with replyTo + HTTPS customEmojis works, unsafe URL stripped
    const chatPromise = waitForEvent(guestSock, 'room:chat_message');
    const chatAck = await emitAck(hostSock, 'chat:send', {
      roomId,
      message: 'Check this :hype:',
      replyTo: { messageId: 'msg_0', senderName: 'Lounge Guest', preview: 'Ready?' },
      customEmojis: [
        {
          id: 'emoji_1',
          shortcode: 'hype',
          imageUrl: 'https://cdn.example.com/hype.webp',
          isAnimated: true
        },
        {
          id: 'emoji_bad',
          shortcode: 'xss',
          imageUrl: 'javascript:alert(1)'
        }
      ]
    });
    assert.equal(chatAck.ok, true);
    const chatEvt = await chatPromise;
    assert.equal(chatEvt.replyTo.senderName, 'Lounge Guest');
    assert.equal(chatEvt.customEmojis.length, 1);
    assert.equal(chatEvt.customEmojis[0].shortcode, 'hype');

    // 2. Host updates roomTheme & switches soundboardPermission to hosts_only
    const settingsPromise = waitForEvent(guestSock, 'room:settings_updated');
    const settingsAck = await emitAck(hostSock, 'room:update_settings', {
      roomId,
      roomTheme: 'aurora',
      soundboardsEnabled: true,
      soundboardPermission: 'hosts_only',
      soundboardCooldownSeconds: 5
    });
    assert.equal(settingsAck.ok, true);
    const settingsEvt = await settingsPromise;
    assert.equal(settingsEvt.roomTheme, 'aurora');
    assert.equal(settingsEvt.soundboardPermission, 'hosts_only');

    // 3. Guest soundboard play is rejected under hosts_only
    const blockedSoundAck = await emitAck(guestSock, 'soundboard:play', {
      roomId,
      soundId: 'snd_1',
      soundName: 'Airhorn',
      audioUrl: 'https://cdn.example.com/horn.mp3'
    });
    assert.equal(blockedSoundAck.ok, false);

    // 4. Host soundboard play succeeds even under hosts_only
    const soundBroadcastPromise = waitForEvent(guestSock, 'room:soundboard_play');
    const hostSoundAck = await emitAck(hostSock, 'soundboard:play', {
      roomId,
      soundId: 'snd_1',
      soundName: 'Airhorn',
      audioUrl: 'https://cdn.example.com/horn.mp3',
      durationMs: 1200
    });
    assert.equal(hostSoundAck.ok, true);
    const soundEvt = await soundBroadcastPromise;
    assert.equal(soundEvt.soundName, 'Airhorn');

    // 5. Allow everyone, verify guest plays once cleanly, then hits per-user cooldown
    const allowAllAck = await emitAck(hostSock, 'room:update_settings', {
      roomId,
      soundboardPermission: 'everyone',
      soundboardCooldownSeconds: 5
    });
    assert.equal(allowAllAck.ok, true);

    const guestSoundBroadcastPromise = waitForEvent(hostSock, 'room:soundboard_play');
    const guestPlayAck = await emitAck(guestSock, 'soundboard:play', {
      roomId,
      soundId: 'snd_2',
      soundName: 'Applause',
      audioUrl: 'https://cdn.example.com/applause.mp3',
      durationMs: 1500
    });
    assert.equal(guestPlayAck.ok, true);
    const guestSoundEvt = await guestSoundBroadcastPromise;
    assert.equal(guestSoundEvt.soundName, 'Applause');

    const cooldownAck = await emitAck(guestSock, 'soundboard:play', {
      roomId,
      soundId: 'snd_2',
      soundName: 'Applause',
      audioUrl: 'https://cdn.example.com/applause.mp3'
    });
    assert.equal(cooldownAck.ok, false);
  });
});


