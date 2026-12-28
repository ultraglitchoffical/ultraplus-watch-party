import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface ServerEnvironment {
  port: number;
  nodeEnv: string;
  isProduction: boolean;
  frontendOrigins: string[];
  allowAllOriginsInDev: boolean;
  roomTokenSecret: string;
  usedEphemeralTokenSecret: boolean;
  redisUrl: string;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  supabaseJwksUrl: string;
  supabaseJwtSecret: string;
  stunUrls: string[];
  turnUrls: string[];
  turnUsername: string;
  turnCredential: string;
  turnSharedSecret: string;
  turnTtlSeconds: number;
  webrtcMaxMeshPeers: number;
  maxRoomCapacity: number;
  cinesrcWatchPartySync: boolean;
  roomTtlMs: number;
  inactivityExpirationMs: number;
  emptyRoomGraceMs: number;
  hostReconnectGraceMs: number;
  participantReconnectGraceMs: number;
  cleanupIntervalMs: number;
  cleanupMaxRetries: number;
  cleanupJobSecret: string;
  adminEmails: string[];
}

const DEFAULT_ADMIN_EMAILS = [
  'victoradesina418@gmail.com',
  'ultraglitchsupport@gmail.com',
  'ultragltichsupport@gmail.com'
];

function parseList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function parseIntEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (typeof raw !== 'string') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return fallback;
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

let cachedEnv: ServerEnvironment | null = null;

export function getEnvironment(forceRefresh = false): ServerEnvironment {
  if (cachedEnv && !forceRefresh) return cachedEnv;

  const nodeEnv = (process.env.NODE_ENV || 'development').trim();
  const isProduction = nodeEnv === 'production';

  const configuredSecret = (process.env.ROOM_TOKEN_SECRET || '').trim();
  const usedEphemeralTokenSecret = configuredSecret.length < 16;
  const roomTokenSecret = usedEphemeralTokenSecret
    ? crypto.randomBytes(32).toString('hex')
    : configuredSecret;

  if (usedEphemeralTokenSecret) {
    console.warn(
      '[ultra-watch-party-server] ROOM_TOKEN_SECRET is unset or shorter than 16 chars; using a process-ephemeral secret. Set ROOM_TOKEN_SECRET in Railway variables so tokens survive restarts.'
    );
  }

  const rawOrigins = parseList(process.env.FRONTEND_ORIGINS || process.env.FRONTEND_ORIGIN);
  const defaultDevOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5173'];
  const defaultProdOrigins = ['https://ultraplus.ai.studio'];
  const frontendOrigins = rawOrigins.length > 0 ? rawOrigins : isProduction ? defaultProdOrigins : defaultDevOrigins;

  if (isProduction && rawOrigins.length === 0) {
    console.warn(
      '[ultra-watch-party-server] FRONTEND_ORIGINS is not explicitly set; defaulting to https://ultraplus.ai.studio. Set FRONTEND_ORIGINS in Railway variables to allow additional preview/custom domains.'
    );
  }

  const supabaseUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseServiceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const supabaseJwksUrl =
    (process.env.SUPABASE_JWKS_URL || '').trim() ||
    (supabaseUrl ? `${supabaseUrl}/auth/v1/.well-known/jwks.json` : '');
  const supabaseJwtSecret = (process.env.SUPABASE_JWT_SECRET || '').trim();

  if (supabaseUrl && !supabaseServiceRoleKey) {
    console.warn(
      '[ultra-watch-party-server] SUPABASE_URL is set without SUPABASE_SERVICE_ROLE_KEY. Database persistence and profile verification are running in degraded in-memory/Redis-only mode.'
    );
  } else if (!supabaseUrl && supabaseServiceRoleKey) {
    console.warn(
      '[ultra-watch-party-server] SUPABASE_SERVICE_ROLE_KEY is set without SUPABASE_URL. Set SUPABASE_URL in Railway variables to activate PostgreSQL persistence.'
    );
  }

  const stunUrls = parseList(process.env.STUN_URLS);
  const resolvedStunUrls =
    stunUrls.length > 0
      ? stunUrls
      : ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];

  const configuredAdmins = parseList(process.env.ADMIN_EMAILS || process.env.LAB_ADMIN_EMAILS).map((email) =>
    email.toLowerCase()
  );
  const adminEmails = Array.from(new Set([...DEFAULT_ADMIN_EMAILS, ...configuredAdmins]));

  cachedEnv = {
    port: parseIntEnv(process.env.PORT, 4000, 1, 65535),
    nodeEnv,
    isProduction,
    frontendOrigins,
    allowAllOriginsInDev: !isProduction && rawOrigins.length === 0,
    roomTokenSecret,
    usedEphemeralTokenSecret,
    redisUrl: (process.env.REDIS_URL || '').trim(),
    supabaseUrl,
    supabaseServiceRoleKey,
    supabaseJwksUrl,
    supabaseJwtSecret,
    stunUrls: resolvedStunUrls,
    turnUrls: parseList(process.env.TURN_URLS),
    turnUsername: (process.env.TURN_USERNAME || '').trim(),
    turnCredential: (process.env.TURN_CREDENTIAL || '').trim(),
    turnSharedSecret: (process.env.TURN_SHARED_SECRET || '').trim(),
    turnTtlSeconds: parseIntEnv(process.env.TURN_TTL_SECONDS, 43200, 60, 604800),
    webrtcMaxMeshPeers: parseIntEnv(process.env.WEBRTC_MAX_MESH_PEERS, 6, 2, 12),
    maxRoomCapacity: parseIntEnv(
      process.env.MAX_PARTICIPANTS || process.env.MAX_ROOM_CAPACITY,
      1000,
      2,
      1000
    ),
    cinesrcWatchPartySync: parseBoolEnv(process.env.CINESRC_WATCH_PARTY_SYNC, true),
    roomTtlMs: parseIntEnv(process.env.ROOM_TTL_MS, 72 * 60 * 60 * 1000, 60_000, 30 * 24 * 60 * 60 * 1000),
    inactivityExpirationMs: parseIntEnv(
      process.env.INACTIVITY_EXPIRATION_MS,
      24 * 60 * 60 * 1000,
      50,
      30 * 24 * 60 * 60 * 1000
    ),
    emptyRoomGraceMs: parseIntEnv(process.env.EMPTY_ROOM_GRACE_MS, 5 * 60 * 1000, 5_000, 24 * 60 * 60 * 1000),
    hostReconnectGraceMs: parseIntEnv(process.env.HOST_RECONNECT_GRACE_MS, 30_000, 2_000, 300_000),
    participantReconnectGraceMs: parseIntEnv(process.env.PARTICIPANT_RECONNECT_GRACE_MS, 45_000, 2_000, 300_000),
    cleanupIntervalMs: parseIntEnv(process.env.CLEANUP_INTERVAL_MS, 60_000, 5_000, 600_000),
    cleanupMaxRetries: parseIntEnv(process.env.CLEANUP_MAX_RETRIES, 3, 1, 10),
    cleanupJobSecret: (process.env.WATCH_PARTY_CLEANUP_JOB_SECRET || '').trim(),
    adminEmails
  };

  return cachedEnv;
}

export function isOriginAllowed(origin: string | undefined, env: ServerEnvironment = getEnvironment()): boolean {
  // Requests without Origin header (server-to-server, curl, native health checks)
  if (!origin) return true;
  if (env.allowAllOriginsInDev) return true;

  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  for (const allowed of env.frontendOrigins) {
    if (allowed === '*') return true;
    if (allowed === cleanOrigin) return true;
    // Wildcard subdomain support e.g. https://*.run.app or https://*.ai.studio (no slashes/colons/ports)
    if (allowed.includes('*')) {
      const escaped = allowed
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\*/g, '[a-zA-Z0-9.-]+');
      const regex = new RegExp(`^${escaped}$`);
      if (regex.test(cleanOrigin)) return true;
    }
  }
  return false;
}

export function buildIceServers(participantId?: string, env: ServerEnvironment = getEnvironment()): {
  iceServers: IceServerEntry[];
  hasTurn: boolean;
  maxRecommendedMeshPeers: number;
} {
  const iceServers: IceServerEntry[] = [];
  if (env.stunUrls.length > 0) {
    iceServers.push({ urls: env.stunUrls });
  }

  let hasTurn = false;
  if (env.turnUrls.length > 0) {
    if (env.turnSharedSecret) {
      // Ephemeral coturn REST credentials
      const expiryUnix = Math.floor(Date.now() / 1000) + env.turnTtlSeconds;
      const cleanId = (participantId || 'guest').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'guest';
      const username = `${expiryUnix}:${cleanId}`;
      const credential = crypto.createHmac('sha1', env.turnSharedSecret).update(username).digest('base64');
      iceServers.push({
        urls: env.turnUrls,
        username,
        credential
      });
      hasTurn = true;
    } else if (env.turnUsername && env.turnCredential) {
      iceServers.push({
        urls: env.turnUrls,
        username: env.turnUsername,
        credential: env.turnCredential
      });
      hasTurn = true;
    }
  }

  return {
    iceServers,
    hasTurn,
    maxRecommendedMeshPeers: env.webrtcMaxMeshPeers
  };
}
