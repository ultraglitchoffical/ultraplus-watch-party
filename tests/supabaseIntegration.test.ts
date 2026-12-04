import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { io as createSocketClient, Socket } from 'socket.io-client';
import { createWatchPartyServer, WatchPartyServerInstance } from '../src/app.js';
import { getEnvironment } from '../src/config/environment.js';
import { resetSupabaseClient } from '../src/services/supabaseClient.js';
import { clearJwksCache } from '../src/services/tokenService.js';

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

async function connectRoomSocket(baseUrl: string, roomId: string, sessionToken: string): Promise<Socket> {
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
  role?: string;
  email?: string;
  name?: string;
  expOffsetSec?: number;
}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: params.kid })).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: params.iss,
      sub: params.sub,
      aud: 'authenticated',
      role: params.role ?? 'authenticated',
      email: params.email ?? 'member@ultraplus.app',
      user_metadata: { full_name: params.name ?? 'ULTRA+ Member' },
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

interface MockSupabaseState {
  tables: Record<string, any[]>;
  failRpcMissing: boolean;
  failMemberInsert: boolean;
  failMessageInsert: boolean;
  rpcCalls: number;
}

function applyPostgrestFilters(rows: any[], searchParams: URLSearchParams): any[] {
  let result = [...rows];
  for (const [key, rawVal] of searchParams.entries()) {
    if (key === 'select' || key === 'order' || key === 'limit' || key === 'offset') continue;

    if (rawVal.startsWith('eq.')) {
      const target = rawVal.slice(3);
      result = result.filter((row) => {
        const v = row[key];
        if (target === 'true') return v === true;
        if (target === 'false') return v === false;
        return String(v ?? '') === target;
      });
    } else if (rawVal.startsWith('is.')) {
      const target = rawVal.slice(3);
      if (target === 'null') {
        result = result.filter((row) => row[key] === null || row[key] === undefined);
      } else if (target === 'true') {
        result = result.filter((row) => row[key] === true);
      } else if (target === 'false') {
        result = result.filter((row) => row[key] === false);
      }
    } else if (rawVal.startsWith('not.in.(') && rawVal.endsWith(')')) {
      const inner = rawVal.slice('not.in.('.length, -1);
      const excluded = inner.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
      result = result.filter((row) => !excluded.includes(String(row[key] ?? '')));
    }
  }

  const orderParam = searchParams.get('order');
  if (orderParam) {
    const [col, dir] = orderParam.split('.');
    const desc = dir?.toLowerCase() === 'desc';
    result.sort((a, b) => {
      const av = String(a[col] ?? '');
      const bv = String(b[col] ?? '');
      return desc ? bv.localeCompare(av) : av.localeCompare(bv);
    });
  }

  const limitParam = Number(searchParams.get('limit'));
  if (Number.isFinite(limitParam) && limitParam > 0) {
    result = result.slice(0, limitParam);
  }
  return result;
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function createMockSupabaseServer(publicJwk: Record<string, any>): {
  state: MockSupabaseState;
  start: () => Promise<string>;
  stop: () => Promise<void>;
} {
  const state: MockSupabaseState = {
    tables: {
      profiles: [],
      watch_parties: [],
      watch_party_members: [],
      watch_party_messages: [],
      watch_party_invitations: [],
      watch_party_bans: [],
      watch_party_reports: [],
      watch_party_sessions: []
    },
    failRpcMissing: false,
    failMemberInsert: false,
    failMessageInsert: false,
    rpcCalls: 0
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method || 'GET';

    // Asymmetric ES256 JWKS endpoint
    if (method === 'GET' && path === '/auth/v1/.well-known/jwks.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }

    // RPC: create_watch_party_with_host
    if (method === 'POST' && path === '/rest/v1/rpc/create_watch_party_with_host') {
      state.rpcCalls += 1;
      const body = await readJsonBody(req);
      if (state.failRpcMissing) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'PGRST202', message: 'Could not find function public.create_watch_party_with_host' }));
        return;
      }
      const nowIso = new Date().toISOString();
      state.tables.watch_parties.push({
        id: body.p_party_id,
        room_code: body.p_room_code,
        title: body.p_title,
        party_name: body.p_party_name,
        description: '',
        host_id: body.p_host_user_id,
        host_participant_id: body.p_host_participant_id,
        host_profile_id: body.p_host_profile_id,
        host_name: body.p_host_name,
        host_avatar: body.p_host_avatar,
        host_is_guest: body.p_host_is_guest,
        media_id: body.p_media_id,
        media_type: body.p_media_type,
        is_private: body.p_is_private,
        status: body.p_status,
        max_participants: body.p_max_participants,
        password_hash: body.p_password_hash,
        selected_server: body.p_selected_server,
        effective_max_age_band: body.p_effective_max_age_band,
        content_snapshot: body.p_content_snapshot,
        settings: body.p_settings,
        playback_state: body.p_playback_state,
        queue: body.p_settings?.queue || [],
        activity_log: body.p_activity_log || [],
        expires_at: body.p_expires_at,
        created_at: nowIso,
        updated_at: nowIso
      });
      state.tables.watch_party_members.push({
        id: crypto.randomUUID(),
        party_id: body.p_party_id,
        user_id: body.p_host_user_id,
        participant_id: body.p_host_participant_id,
        profile_id: body.p_host_profile_id,
        guest_name: body.p_host_is_guest ? body.p_host_name : null,
        display_name: body.p_host_name,
        avatar: body.p_host_avatar,
        role: 'host',
        is_host: true,
        is_co_host: false,
        is_guest: body.p_host_is_guest,
        status: 'connected',
        is_muted: true,
        is_camera_on: false,
        mic_allowed_by_host: true,
        camera_allowed_by_host: true,
        max_age_band: body.p_effective_max_age_band,
        rating_region: body.p_rating_region,
        joined_at: nowIso,
        last_seen_at: nowIso,
        left_at: null,
        updated_at: nowIso
      });
      state.tables.watch_party_sessions.push({
        id: body.p_session_id,
        party_id: body.p_party_id,
        participant_id: body.p_host_participant_id,
        user_id: body.p_host_user_id,
        profile_id: body.p_host_profile_id,
        display_name: body.p_host_name,
        is_guest: body.p_host_is_guest,
        role: 'host',
        session_token_hash: body.p_session_token_hash,
        status: 'active',
        started_at: nowIso,
        last_seen_at: nowIso,
        expires_at: body.p_session_expires_at,
        updated_at: nowIso
      });
      if (body.p_system_message) {
        state.tables.watch_party_messages.push({
          id: body.p_system_message_id || crypto.randomUUID(),
          party_id: body.p_party_id,
          sender_id: null,
          participant_id: 'system',
          profile_id: 'system',
          sender_name: 'ULTRA+ System',
          is_host: false,
          is_co_host: false,
          is_guest: false,
          message: body.p_system_message,
          message_type: 'system',
          is_spoiler: false,
          created_at: nowIso
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body.p_party_id));
      return;
    }

    // PostgREST table endpoint
    const match = path.match(/^\/rest\/v1\/([a-z0-9_]+)$/);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: `Unknown route: ${path}` }));
      return;
    }

    const tableName = match[1];
    const table = state.tables[tableName];
    if (!table) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: '42P01', message: `Table ${tableName} does not exist` }));
      return;
    }

    if (method === 'GET') {
      const filtered = applyPostgrestFilters(table, url.searchParams);
      const acceptHeader = String(req.headers.accept || '');
      if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
        if (filtered.length === 0) {
          res.writeHead(406, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'PGRST116',
              details: 'The result contains 0 rows',
              message: 'JSON object requested, multiple (or no) rows returned'
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(filtered[0]));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(filtered));
      return;
    }

    if (method === 'POST') {
      if (tableName === 'watch_party_members' && state.failMemberInsert) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'XX000', message: 'Simulated member insert failure' }));
        return;
      }
      if (tableName === 'watch_party_messages' && state.failMessageInsert) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'XX000', message: 'Simulated watch_party_messages write failure' }));
        return;
      }

      const body = await readJsonBody(req);
      const rowsToInsert = Array.isArray(body) ? body : [body];
      for (const r of rowsToInsert) {
        table.push({ ...r });
      }
      const prefer = String(req.headers.prefer || '');
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(prefer.includes('return=representation') ? JSON.stringify(rowsToInsert) : JSON.stringify([]));
      return;
    }

    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      const matched = new Set(applyPostgrestFilters(table, url.searchParams));
      for (let i = 0; i < table.length; i++) {
        if (matched.has(table[i])) {
          table[i] = { ...table[i], ...body };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    if (method === 'DELETE') {
      const matched = new Set(applyPostgrestFilters(table, url.searchParams));
      state.tables[tableName] = table.filter((row) => !matched.has(row));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }

    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Method not allowed' }));
  });

  return {
    state,
    start: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          resolve(`http://127.0.0.1:${port}`);
        });
      }),
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      })
  };
}

test('ULTRA+ Watch Party Supabase Database + ES256 JWKS Integration Suite', async (t) => {
  // Generate real ES256 (P-256) keypair matching Supabase Auth asymmetric JWT signing
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exportedPub = publicKey.export({ format: 'jwk' }) as Record<string, any>;
  const jwkKid = 'test-es256-key-1';
  const publicJwk = { ...exportedPub, kid: jwkKid, alg: 'ES256', use: 'sig' };

  const mockSupabase = createMockSupabaseServer(publicJwk);
  const mockSupabaseUrl = await mockSupabase.start();

  // Seed realistic ULTRA+ profiles belonging to two distinct Supabase users
  const hostUserId = crypto.randomUUID();
  const hostProfileId = 'prof_1796290242551_host';
  const otherUserId = crypto.randomUUID();
  const otherProfileId = 'prof_1796290242999_other';

  mockSupabase.state.tables.profiles.push(
    {
      id: hostUserId,
      user_id: hostUserId,
      profile_id: hostProfileId,
      name: 'Real Account Name',
      display_name: 'Display Host',
      username: 'cinema_vip',
      avatar: 'https://cdn.example/avatar.png',
      watch_party_identity: { displayNameType: 'custom', customPartyName: 'Theater Commander' },
      privacy_settings: { showWatchPartyIdentity: true },
      age_band: '16+',
      rating_region: 'US',
      is_kids: false
    },
    {
      id: otherUserId,
      user_id: otherUserId,
      profile_id: otherProfileId,
      name: 'Other User',
      display_name: 'Other Viewer',
      username: 'other_viewer',
      age_band: '13+',
      rating_region: 'US',
      is_kids: false
    }
  );

  // Configure env to point backend to mock Supabase + ES256 JWKS
  const prevEnv = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_JWKS_URL: process.env.SUPABASE_JWKS_URL,
    ROOM_TOKEN_SECRET: process.env.ROOM_TOKEN_SECRET
  };

  process.env.SUPABASE_URL = mockSupabaseUrl;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_service_role_key_do_not_expose';
  process.env.SUPABASE_JWKS_URL = `${mockSupabaseUrl}/auth/v1/.well-known/jwks.json`;
  process.env.ROOM_TOKEN_SECRET = 'test_secret_key_for_supabase_integration_suite_32b';
  clearJwksCache();
  resetSupabaseClient();
  getEnvironment(true);

  const server: WatchPartyServerInstance = await createWatchPartyServer();
  const port = await server.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const openSockets: Socket[] = [];

  t.after(async () => {
    openSockets.forEach((s) => s.disconnect());
    await server.shutdown();
    await mockSupabase.stop();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearJwksCache();
    resetSupabaseClient();
    getEnvironment(true);
  });

  await t.test('1. /health reports supabase_postgres mode with zero secrets leaked', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.supabasePersistence.enabled, true);
    assert.equal(body.supabasePersistence.mode, 'supabase_postgres');
    assert.equal(body.supabasePersistence.jwksConfigured, true);
    assert.equal(JSON.stringify(body).includes('sb_secret'), false);
  });

  await t.test('2. Live Supabase project JWKS endpoint serves valid ES256 public key (read-only check)', async () => {
    const res = await fetch('https://xeixvjbecmtsfbhulmpt.supabase.co/auth/v1/.well-known/jwks.json', {
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.ok(Array.isArray(body.keys) && body.keys.length >= 1, 'Expected at least 1 active JWK on live Supabase project');
    const keyObj = crypto.createPublicKey({ key: body.keys[0], format: 'jwk' });
    assert.ok(keyObj.type === 'public');
  });

  await t.test('3. ES256 JWT auth, expired/spoofed token rejection & profile ownership checks', async () => {
    const expiredToken = signEs256Jwt({
      privateKey,
      kid: jwkKid,
      iss: `${mockSupabaseUrl}/auth/v1`,
      sub: hostUserId,
      expOffsetSec: -120
    });

    const expRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${expiredToken}` },
      body: JSON.stringify({
        partyName: 'Expired Room',
        host: { name: 'Host', isGuest: false },
        content: { tmdbId: 157336, type: 'movie', title: 'Interstellar' }
      })
    });
    assert.equal(expRes.status, 401);
    const expJson = (await expRes.json()) as any;
    assert.equal(expJson.code, 'AUTH_EXPIRED');

    // Sending anon role token should fail 401 INVALID_AUTH_TOKEN
    const anonJwt = signEs256Jwt({
      privateKey,
      kid: jwkKid,
      iss: `${mockSupabaseUrl}/auth/v1`,
      sub: hostUserId,
      role: 'anon'
    });
    const anonRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${anonJwt}` },
      body: JSON.stringify({
        partyName: 'Anon JWT Attempt',
        host: { name: 'Host', isGuest: false },
        content: { tmdbId: 157336, type: 'movie', title: 'Interstellar' }
      })
    });
    assert.equal(anonRes.status, 401);
    assert.equal(((await anonRes.json()) as any).code, 'INVALID_AUTH_TOKEN');

    // Member claiming isGuest: false WITHOUT Authorization header must fail 401 UNAUTHORIZED
    const noJwtMemberRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Fake Member Attempt',
        host: { name: 'Spoof', isGuest: false },
        content: { tmdbId: 157336, type: 'movie', title: 'Interstellar' }
      })
    });
    assert.equal(noJwtMemberRes.status, 401);

    // Host JWT trying to use another user's profileId must fail 403 FORBIDDEN_PROFILE
    const validHostToken = signEs256Jwt({
      privateKey,
      kid: jwkKid,
      iss: `${mockSupabaseUrl}/auth/v1`,
      sub: hostUserId
    });
    const spoofProfileRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${validHostToken}` },
      body: JSON.stringify({
        partyName: 'Spoofed Profile Room',
        host: { profileId: otherProfileId, name: 'Spoofer', isGuest: false },
        content: { tmdbId: 157336, type: 'movie', title: 'Interstellar' }
      })
    });
    assert.equal(spoofProfileRes.status, 403);
    assert.equal(((await spoofProfileRes.json()) as any).code, 'FORBIDDEN_PROFILE');
  });

  await t.test('4. Transactional room creation, UUID/profile_id mapping, and compensation rollback', async () => {
    const validHostToken = signEs256Jwt({
      privateKey,
      kid: jwkKid,
      iss: `${mockSupabaseUrl}/auth/v1`,
      sub: hostUserId
    });

    // Happy path via create_watch_party_with_host RPC
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${validHostToken}` },
      body: JSON.stringify({
        partyName: 'Persistent Dune Party',
        privacy: 'private',
        password: 'spice-must-flow',
        server: 'vidzen',
        host: { profileId: hostProfileId, name: 'Ignored Client Name', isGuest: false },
        content: { tmdbId: 438631, type: 'movie', title: 'Dune', year: 2021 }
      })
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    assert.match(created.room.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(created.participant.profileId, hostProfileId);
    assert.equal(created.participant.name, 'Theater Commander'); // Resolved from Supabase profile watch_party_identity
    assert.equal(created.participant.supabaseUserId, hostUserId);
    assert.equal(mockSupabase.state.rpcCalls, 1);
    assert.equal(mockSupabase.state.tables.watch_parties.length, 1);
    assert.equal(mockSupabase.state.tables.watch_parties[0].status, 'active', 'OPEN application state must persist as lowercase active');
    assert.equal(mockSupabase.state.tables.watch_party_members.length, 1);
    assert.equal(mockSupabase.state.tables.watch_party_sessions.length, 1);
    assert.equal(mockSupabase.state.tables.watch_party_messages.length, 1);

    // Fallback sequential rollback when member insert fails -> zero orphaned watch_parties row!
    mockSupabase.state.failRpcMissing = true;
    mockSupabase.state.failMemberInsert = true;
    const beforePartyCount = mockSupabase.state.tables.watch_parties.length;
    const failRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partyName: 'Should Rollback',
        privacy: 'public',
        host: { name: 'Guest Failover', isGuest: true },
        content: { tmdbId: 603, type: 'movie', title: 'The Matrix' }
      })
    });
    assert.equal(failRes.status, 500);
    assert.equal(
      mockSupabase.state.tables.watch_parties.length,
      beforePartyCount,
      'Orphaned watch_parties row must be rolled back on member insert failure'
    );
    mockSupabase.state.failRpcMissing = false;
    mockSupabase.state.failMemberInsert = false;
  });

  await t.test('5. Invitations, Guest Join (no UUID in guest DB cols), Fail-Closed Chat, Bans, Reports & Restart Rehydration', async () => {
    const validHostToken = signEs256Jwt({
      privateKey,
      kid: jwkKid,
      iss: `${mockSupabaseUrl}/auth/v1`,
      sub: hostUserId
    });

    // Create private passworded room
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${validHostToken}` },
      body: JSON.stringify({
        partyName: 'Persistence & Recovery Room',
        privacy: 'private',
        password: 'vault-password-1',
        server: 'moviesapi',
        host: { profileId: hostProfileId, name: 'Host', isGuest: false },
        content: { tmdbId: 27205, type: 'movie', title: 'Inception', year: 2010 }
      })
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    const roomId = created.room.id;
    const roomCode = created.room.roomCode;

    // Host generates single-use invitation
    const inviteRes = await fetch(`${baseUrl}/api/rooms/${roomId}/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Watch-Party-Session': created.sessionToken
      },
      body: JSON.stringify({ role: 'participant', maxUses: 1, expiresInHours: 12 })
    });
    assert.equal(inviteRes.status, 201);
    const inviteJson = (await inviteRes.json()) as any;
    assert.ok(inviteJson.inviteToken.startsWith('wpi_'));
    const storedInvite = mockSupabase.state.tables.watch_party_invitations.find(
      (i) => i.id === inviteJson.invitation.id
    );
    assert.ok(storedInvite && !storedInvite.invite_token.includes(inviteJson.inviteToken), 'Raw invite token must NOT be persisted in DB');

    // Guest joins using inviteToken WITHOUT password (bypass works) and client tries passing fake UUID participantId
    const guestJoinRes = await fetch(`${baseUrl}/api/rooms/${roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        participantId: hostUserId, // attempted spoofing of host UUID as guest
        name: 'Invited Guest Sam',
        isGuest: true,
        inviteToken: inviteJson.inviteToken
      })
    });
    assert.equal(guestJoinRes.status, 200);
    const guestJoined = (await guestJoinRes.json()) as any;
    assert.ok(guestJoined.participant.id.startsWith('guest_'), 'Guest spoofing UUID must be coerced to guest_ ID');
    const dbGuestMember = mockSupabase.state.tables.watch_party_members.find(
      (m) => m.party_id === roomId && m.participant_id === guestJoined.participant.id
    );
    assert.equal(dbGuestMember.user_id, null, 'Guest member user_id UUID column must remain NULL');

    // Reusing single-use invite token returns 401 INVALID_INVITE
    const reuseRes = await fetch(`${baseUrl}/api/rooms/${roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Second Guest',
        isGuest: true,
        inviteToken: inviteJson.inviteToken
      })
    });
    assert.equal(reuseRes.status, 401);
    assert.equal(((await reuseRes.json()) as any).code, 'INVALID_INVITE');

    // Connect Host + Guest via Socket.IO
    const hostSock = await connectRoomSocket(baseUrl, roomId, created.sessionToken);
    const guestSock = await connectRoomSocket(baseUrl, roomId, guestJoined.sessionToken);
    openSockets.push(hostSock, guestSock);

    // Send persisted chat message
    const guestChatPromise = waitForEvent(guestSock, 'room:chat_message');
    const chatAck = await emitAck(hostSock, 'chat:send', {
      roomId,
      message: 'This persists in PostgreSQL!',
      isSpoiler: false
    });
    assert.equal(chatAck.ok, true);
    const receivedMsg = await guestChatPromise;
    assert.equal(receivedMsg.message, 'This persists in PostgreSQL!');

    // Fail-closed chat write test: simulate Supabase outage -> ack ok: false AND zero broadcast to guest
    let broadcastDuringOutage = false;
    guestSock.once('room:chat_message', () => {
      broadcastDuringOutage = true;
    });
    mockSupabase.state.failMessageInsert = true;
    const failedChatAck = await emitAck(hostSock, 'chat:send', {
      roomId,
      message: 'Should NOT broadcast if DB insert fails'
    });
    mockSupabase.state.failMessageInsert = false;
    assert.equal(failedChatAck.ok, false);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(broadcastDuringOutage, false, 'Failed DB chat insert must NEVER broadcast live');

    // Participant submits safety report -> persisted in watch_party_reports
    const reportRes = await fetch(`${baseUrl}/api/rooms/${roomId}/reports`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Watch-Party-Session': guestJoined.sessionToken
      },
      body: JSON.stringify({
        reason: 'Test moderation report',
        category: 'spam',
        details: 'Automated verification'
      })
    });
    assert.equal(reportRes.status, 201);
    assert.equal(mockSupabase.state.tables.watch_party_reports.length, 1);

    // Host views reports
    const listReportsRes = await fetch(`${baseUrl}/api/rooms/${roomId}/reports`, {
      headers: { 'X-Watch-Party-Session': created.sessionToken }
    });
    assert.equal(listReportsRes.status, 200);
    const reportsJson = (await listReportsRes.json()) as any;
    assert.equal(reportsJson.reports.length, 1);

    // SIMULATE RAILWAY SERVER RESTART: wipe in-memory RoomStore completely!
    await server.roomStore.delete(roomId);
    assert.equal(await server.roomStore.getById(roomId), null);

    // Preview reloads room transparently from Supabase PostgreSQL
    const previewAfterRestart = await fetch(`${baseUrl}/api/rooms/${roomCode}/preview`);
    assert.equal(previewAfterRestart.status, 200);
    const previewJson = (await previewAfterRestart.json()) as any;
    assert.equal(previewJson.room.id, roomId);
    assert.equal(previewJson.room.partyName, 'Persistence & Recovery Room');

    // Fetch persisted messages endpoint after restart returns system msg + persisted chat msg (not failed one)
    const msgCountBefore = mockSupabase.state.tables.watch_party_messages.filter((m) => m.party_id === roomId).length;
    const msgsRes = await fetch(`${baseUrl}/api/rooms/${roomId}/messages`, {
      headers: { 'X-Watch-Party-Session': created.sessionToken }
    });
    assert.equal(msgsRes.status, 200);
    const msgsJson = (await msgsRes.json()) as any;
    assert.equal(msgsJson.messages.length, msgCountBefore);
    assert.equal(msgsJson.messages.some((m: any) => m.message === 'This persists in PostgreSQL!'), true);
    assert.equal(msgsJson.messages.some((m: any) => m.message.includes('Should NOT broadcast')), false);

    // Host bans Guest -> persists in watch_party_bans AND survives restart cache wipe
    const kickAck = await emitAck(hostSock, 'room:kick', {
      roomId,
      targetParticipantId: guestJoined.participant.id
    });
    assert.equal(kickAck.ok, true);
    assert.equal(
      mockSupabase.state.tables.watch_party_bans.some(
        (b) => b.party_id === roomId && b.participant_id === guestJoined.participant.id && b.is_active === true
      ),
      true
    );

    await server.roomStore.delete(roomId); // clear cache again
    const bannedJoinAfterRestart = await fetch(`${baseUrl}/api/rooms/${roomCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        participantId: guestJoined.participant.id,
        name: 'Invited Guest Sam',
        isGuest: true,
        password: 'vault-password-1'
      })
    });
    assert.equal(bannedJoinAfterRestart.status, 403);
    assert.equal(((await bannedJoinAfterRestart.json()) as any).code, 'BANNED');
  });
});
