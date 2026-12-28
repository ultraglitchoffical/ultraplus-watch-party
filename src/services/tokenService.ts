import crypto, { JsonWebKey as NodeJsonWebKey, KeyObject } from 'node:crypto';
import { getEnvironment } from '../config/environment.js';
import { AuthenticatedMemberContext, RoomRole, RoomSessionTokenPayload } from '../types/participant.js';
import { isValidUuid } from '../utils/identifiers.js';

const TOKEN_PREFIX = 'wp_tok_v1';
const DEFAULT_ROOM_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_REFRESH_MIN_GAP_MS = 2_500;

export type SupabaseJwtVerificationResult =
  | { valid: true; member: AuthenticatedMemberContext; algorithm: string }
  | { valid: false; reason: 'missing' | 'expired' | 'invalid' | 'unconfigured'; error: string };

interface JwkEntry extends NodeJsonWebKey {
  kid?: string;
  alg?: string;
  kty: string;
  use?: string;
}

interface JwksCacheRecord {
  url: string;
  fetchedAt: number;
  lastRefreshAttemptAt: number;
  keysByKid: Map<string, { jwk: JwkEntry; keyObject: KeyObject }>;
  allKeys: Array<{ jwk: JwkEntry; keyObject: KeyObject }>;
}

let jwksCache: JwksCacheRecord | null = null;

export function clearJwksCache(): void {
  jwksCache = null;
}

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

async function fetchJwksKeys(jwksUrl: string, forceRefresh = false): Promise<JwksCacheRecord | null> {
  const now = Date.now();
  if (
    !forceRefresh &&
    jwksCache &&
    jwksCache.url === jwksUrl &&
    now - jwksCache.fetchedAt < JWKS_CACHE_TTL_MS
  ) {
    return jwksCache;
  }

  if (
    forceRefresh &&
    jwksCache &&
    jwksCache.url === jwksUrl &&
    now - jwksCache.lastRefreshAttemptAt < JWKS_REFRESH_MIN_GAP_MS
  ) {
    return jwksCache;
  }

  if (jwksCache && jwksCache.url === jwksUrl) {
    jwksCache.lastRefreshAttemptAt = now;
  }

  try {
    const response = await fetch(jwksUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000)
    });
    if (!response.ok) {
      return jwksCache && jwksCache.url === jwksUrl ? jwksCache : null;
    }
    const body = (await response.json()) as { keys?: JwkEntry[] };
    const rawKeys = Array.isArray(body?.keys) ? body.keys : [];
    const keysByKid = new Map<string, { jwk: JwkEntry; keyObject: KeyObject }>();
    const allKeys: Array<{ jwk: JwkEntry; keyObject: KeyObject }> = [];

    for (const jwk of rawKeys) {
      if (!jwk || !jwk.kty) continue;
      try {
        const keyObject = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        const entry = { jwk, keyObject };
        allKeys.push(entry);
        if (typeof jwk.kid === 'string' && jwk.kid.trim()) {
          keysByKid.set(jwk.kid.trim(), entry);
        }
      } catch {
        // Skip unsupported JWK entries cleanly
      }
    }

    jwksCache = {
      url: jwksUrl,
      fetchedAt: now,
      lastRefreshAttemptAt: now,
      keysByKid,
      allKeys
    };
    return jwksCache;
  } catch {
    return jwksCache && jwksCache.url === jwksUrl ? jwksCache : null;
  }
}

function verifyAsymmetricSignature(
  alg: string,
  signingInput: string,
  signatureB64Url: string,
  entry: { jwk: JwkEntry; keyObject: KeyObject }
): boolean {
  try {
    const data = Buffer.from(signingInput, 'utf8');
    const sig = Buffer.from(signatureB64Url, 'base64url');
    if (alg === 'ES256') {
      return crypto.verify('sha256', data, { key: entry.keyObject, dsaEncoding: 'ieee-p1363' }, sig);
    }
    if (alg === 'ES384') {
      return crypto.verify('sha384', data, { key: entry.keyObject, dsaEncoding: 'ieee-p1363' }, sig);
    }
    if (alg === 'RS256') {
      return crypto.verify('RSA-SHA256', data, entry.keyObject, sig);
    }
    if (alg === 'EdDSA') {
      return crypto.verify(null, data, entry.keyObject, sig);
    }
    return false;
  } catch {
    return false;
  }
}

function validateSupabaseClaims(claims: Record<string, any>, expectedSupabaseUrl: string): SupabaseJwtVerificationResult {
  if (!claims || typeof claims !== 'object') {
    return { valid: false, reason: 'invalid', error: 'Malformed JWT claims payload.' };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof claims.exp === 'number' && nowSeconds >= claims.exp) {
    return { valid: false, reason: 'expired', error: 'Supabase access token has expired.' };
  }
  if (typeof claims.nbf === 'number' && nowSeconds < claims.nbf) {
    return { valid: false, reason: 'invalid', error: 'Supabase access token is not yet valid.' };
  }

  if (expectedSupabaseUrl && typeof claims.iss === 'string') {
    const normalizedIss = claims.iss.trim().replace(/\/+$/, '');
    const expectedIss = `${expectedSupabaseUrl.replace(/\/+$/, '')}/auth/v1`;
    if (normalizedIss !== expectedIss) {
      return { valid: false, reason: 'invalid', error: 'Token issuer does not match configured Supabase project.' };
    }
  }

  // Reject Supabase anon/service role API JWTs masquerading as user tokens
  if (claims.role === 'anon' || claims.role === 'service_role') {
    return { valid: false, reason: 'invalid', error: 'Bearer token does not represent an authenticated user.' };
  }

  if (typeof claims.sub !== 'string' || !claims.sub.trim() || !isValidUuid(claims.sub)) {
    return { valid: false, reason: 'invalid', error: 'Authenticated token is missing a valid UUID subject.' };
  }

  const emailVerified =
    claims.user_metadata?.email_verified === false || claims.email_verified === false
      ? false
      : Boolean(claims.user_metadata?.email_verified ?? claims.email_verified ?? true);
  const appMetadataRole =
    typeof claims.app_metadata?.role === 'string' ? claims.app_metadata.role.trim() : undefined;
  const appMetadataAdmin = claims.app_metadata?.admin === true;

  return {
    valid: true,
    algorithm: 'verified',
    member: {
      userId: claims.sub.trim(),
      email: typeof claims.email === 'string' ? claims.email : undefined,
      name:
        typeof claims.user_metadata?.full_name === 'string'
          ? claims.user_metadata.full_name
          : typeof claims.user_metadata?.name === 'string'
          ? claims.user_metadata.name
          : undefined,
      role: typeof claims.role === 'string' ? claims.role : undefined,
      emailVerified,
      appMetadataRole,
      appMetadataAdmin
    }
  };
}

/**
 * Verifies Supabase user JWTs using asymmetric JWKS (ES256/RS256/EdDSA) as primary,
 * with optional legacy HS256 fallback only when SUPABASE_JWT_SECRET is explicitly configured.
 */
export async function verifySupabaseJwtDetailed(bearerToken: unknown): Promise<SupabaseJwtVerificationResult> {
  if (typeof bearerToken !== 'string' || !bearerToken.trim()) {
    return { valid: false, reason: 'missing', error: 'No bearer token provided.' };
  }

  const env = getEnvironment();
  if (!env.supabaseJwksUrl && !env.supabaseJwtSecret) {
    return {
      valid: false,
      reason: 'unconfigured',
      error: 'Supabase JWT verification is not configured on Watch Party server.'
    };
  }

  const parts = bearerToken.trim().split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'invalid', error: 'Invalid JWT structure.' };
  }
  const [headerB64, payloadB64, sigB64] = parts;

  let header: Record<string, any>;
  let claims: Record<string, any>;
  try {
    header = JSON.parse(base64UrlDecode(headerB64));
    claims = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    return { valid: false, reason: 'invalid', error: 'Invalid JWT encoding.' };
  }

  const alg = typeof header?.alg === 'string' ? header.alg : '';
  const signingInput = `${headerB64}.${payloadB64}`;

  // Optional legacy HS256 verification
  if (alg === 'HS256') {
    if (!env.supabaseJwtSecret) {
      return { valid: false, reason: 'invalid', error: 'HS256 token rejected (legacy secret not configured).' };
    }
    const expectedSig = crypto
      .createHmac('sha256', env.supabaseJwtSecret)
      .update(signingInput)
      .digest('base64url');
    const sigBuf = Buffer.from(sigB64);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { valid: false, reason: 'invalid', error: 'Invalid JWT signature.' };
    }
    const checked = validateSupabaseClaims(claims, env.supabaseUrl);
    return checked.valid ? { ...checked, algorithm: 'HS256' } : checked;
  }

  // Asymmetric JWKS verification (Supabase ES256 / RS256 / EdDSA)
  if (!env.supabaseJwksUrl) {
    return { valid: false, reason: 'unconfigured', error: 'SUPABASE_JWKS_URL / SUPABASE_URL is not set.' };
  }
  if (!['ES256', 'ES384', 'RS256', 'EdDSA'].includes(alg)) {
    return { valid: false, reason: 'invalid', error: `Unsupported JWT signing algorithm: ${alg || 'none'}` };
  }

  const kid = typeof header?.kid === 'string' ? header.kid.trim() : '';
  let cache = await fetchJwksKeys(env.supabaseJwksUrl, false);
  if (!cache || (kid && !cache.keysByKid.has(kid))) {
    cache = await fetchJwksKeys(env.supabaseJwksUrl, true);
  }
  if (!cache || cache.allKeys.length === 0) {
    return { valid: false, reason: 'unconfigured', error: 'Unable to retrieve Supabase JWKS signing keys.' };
  }

  const candidates = kid && cache.keysByKid.has(kid) ? [cache.keysByKid.get(kid)!] : cache.allKeys;
  const sigValid = candidates.some((entry) => verifyAsymmetricSignature(alg, signingInput, sigB64, entry));
  if (!sigValid) {
    return { valid: false, reason: 'invalid', error: 'Invalid Supabase JWT signature.' };
  }

  const checked = validateSupabaseClaims(claims, env.supabaseUrl);
  return checked.valid ? { ...checked, algorithm: alg } : checked;
}

export async function verifyOptionalSupabaseJwt(bearerToken: unknown): Promise<AuthenticatedMemberContext | null> {
  const res = await verifySupabaseJwtDetailed(bearerToken);
  return res.valid ? res.member : null;
}
