import crypto from 'node:crypto';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function generateUuid(): string {
  return crypto.randomUUID();
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/**
 * Room ID uses a real PostgreSQL UUID so watch_parties.id and foreign keys never hit 22P02 UUID syntax errors.
 */
export function generateRoomId(): string {
  return crypto.randomUUID();
}

export function generateParticipantId(isGuest: boolean): string {
  const prefix = isGuest ? 'guest' : 'usr';
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function generateRoomCode(length = 6): string {
  const bytes = crypto.randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `WP-${code}`;
}

export function generateEntityId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function generateInviteToken(): string {
  return `wpi_${crypto.randomBytes(18).toString('base64url')}`;
}

export function hashOpaqueToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function hashRoomPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyRoomPassword(password: string, storedHash?: string | null): boolean {
  if (!storedHash) return true;
  if (!password) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexDigest] = parts;
  try {
    const candidate = crypto.scryptSync(password, salt, 32);
    const expected = Buffer.from(hexDigest, 'hex');
    if (candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}
