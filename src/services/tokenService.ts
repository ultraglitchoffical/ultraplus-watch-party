import crypto from 'node:crypto';
import { getEnvironment } from '../config/environment.js';
import { AuthenticatedMemberContext, RoomRole, RoomSessionTokenPayload } from '../types/participant.js';

const TOKEN_PREFIX = 'wp_tok_v1';
const DEFAULT_ROOM_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

export function issueRoomSessionToken(params: {
  participantId: string;
  profileId: string;
  roomId: string;
  roomCode: string;
  role: RoomRole;
  isGuest: boolean;
  supabaseUserId?: string;
  ttlMs?: number;
}): { token: string; expiresAt: number } {
  const env = getEnvironment();
  const now = Date.now();
  const expiresAt = now + (params.ttlMs ?? DEFAULT_ROOM_TOKEN_TTL_MS);

  const payload: RoomSessionTokenPayload = {
    v: 1,
    participantId: params.participantId,
    profileId: params.profileId,
    roomId: params.roomId,
    roomCode: params.roomCode,
    role: params.role,
    isGuest: params.isGuest,
    ...(params.supabaseUserId ? { supabaseUserId: params.supabaseUserId } : {}),
    iat: now,
    exp: expiresAt
  };

  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', env.roomTokenSecret)
    .update(`${TOKEN_PREFIX}.${encodedPayload}`)
    .digest('base64url');

  return {
    token: `${TOKEN_PREFIX}.${encodedPayload}.${signature}`,
    expiresAt
  };
}

export function verifyRoomSessionToken(token: unknown): RoomSessionTokenPayload | null {
  if (typeof token !== 'string' || !token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;

  const [, encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return null;

  const env = getEnvironment();
  const expectedSig = crypto
    .createHmac('sha256', env.roomTokenSecret)
    .update(`${TOKEN_PREFIX}.${encodedPayload}`)
    .digest('base64url');

  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload)) as RoomSessionTokenPayload;
    if (!payload || payload.v !== 1 || !payload.participantId || !payload.roomId || !payload.exp) {
      return null;
    }
    if (Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/**
 * Optional verification of Supabase HS256 JWTs when SUPABASE_JWT_SECRET is configured.
 * Watch Party never requires authentication — if unconfigured or absent, callers treat the user cleanly as unverified/guest.
 */
export function verifyOptionalSupabaseJwt(bearerToken: unknown): AuthenticatedMemberContext | null {
  if (typeof bearerToken !== 'string' || !bearerToken) return null;
  const env = getEnvironment();
  if (!env.supabaseJwtSecret) return null;

  const parts = bearerToken.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  try {
    const header = JSON.parse(base64UrlDecode(headerB64));
    if (header.alg !== 'HS256') return null;

    const expectedSig = crypto
      .createHmac('sha256', env.supabaseJwtSecret)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64url');

    const sigBuf = Buffer.from(sigB64);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    const claims = JSON.parse(base64UrlDecode(payloadB64));
    if (!claims.sub || (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now())) {
      return null;
    }

    return {
      userId: String(claims.sub),
      email: typeof claims.email === 'string' ? claims.email : undefined,
      name:
        typeof claims.user_metadata?.full_name === 'string'
          ? claims.user_metadata.full_name
          : typeof claims.user_metadata?.name === 'string'
          ? claims.user_metadata.name
          : undefined
    };
  } catch {
    return null;
  }
}
