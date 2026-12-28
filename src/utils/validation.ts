import { getDefaultWatchPartyProvider } from '../config/providerRegistry.js';
import { CreateRoomInput, JoinRoomInput } from '../types/participant.js';
import { UltraAgeBand } from '../types/room.js';

const AGE_BAND_ORDER: Record<UltraAgeBand, number> = {
  G: 0,
  '7+': 1,
  '13+': 2,
  '16+': 3,
  '18+': 4
};

export function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLength);
}

export function normalizeDisplayName(value: unknown, fallback = 'Guest Viewer'): string {
  const clean = sanitizeText(value, 48);
  return clean.length >= 1 ? clean : fallback;
}

export function normalizeRoomCodeOrId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

export function sanitizeAvatarUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // Allow compact built-in Watch Party preset avatar tokens (e.g. preset:crimson)
  if (/^preset:[a-z0-9_-]{2,24}$/.test(trimmed)) {
    return trimmed;
  }

  // Allow strictly safe raster data URIs up to ~64KB (reject SVG/scripts/HTML)
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return trimmed.length <= 65_536 ? trimmed : undefined;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))
    ) {
      return trimmed.slice(0, 500);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function sanitizeTmdbImage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) return trimmed.slice(0, 250);
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed.slice(0, 400);
    }
  } catch {
    return null;
  }
  return null;
}

export function isValidAgeBand(band: unknown): band is UltraAgeBand {
  return typeof band === 'string' && band in AGE_BAND_ORDER;
}

export function computeStrictestAgeBand(bands: Array<UltraAgeBand | undefined>): UltraAgeBand | undefined {
  const valid = bands.filter(isValidAgeBand);
  if (valid.length === 0) return undefined;
  return valid.reduce((strictest, curr) =>
    AGE_BAND_ORDER[curr] < AGE_BAND_ORDER[strictest] ? curr : strictest
  );
}

export function validateCreateRoomInput(body: unknown): { valid: true; data: CreateRoomInput } | { valid: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request payload must be a JSON object.' };
  }
  const raw = body as Record<string, any>;
  if (!raw.content || typeof raw.content !== 'object') {
    return { valid: false, error: 'Content metadata is required to create a Watch Party.' };
  }

  const tmdbId = Number(raw.content.tmdbId ?? raw.content.id);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return { valid: false, error: 'A valid positive TMDB ID is required.' };
  }

  const type = raw.content.type === 'tv' ? 'tv' : raw.content.type === 'movie' ? 'movie' : null;
  if (!type) {
    return { valid: false, error: 'Content type must be "movie" or "tv".' };
  }

  const title = sanitizeText(raw.content.title, 160);
  if (!title) {
    return { valid: false, error: 'Content title is required.' };
  }

  const hostRaw = raw.host && typeof raw.host === 'object' ? raw.host : {};
  const hostName = normalizeDisplayName(hostRaw.name, 'Guest Host');
  const seasonNumber = raw.seasonNumber !== undefined ? Number(raw.seasonNumber) : undefined;
  const episodeNumber = raw.episodeNumber !== undefined ? Number(raw.episodeNumber) : undefined;

  if (type === 'tv') {
    if (seasonNumber !== undefined && (!Number.isInteger(seasonNumber) || seasonNumber < 0)) {
      return { valid: false, error: 'Season number must be a non-negative integer.' };
    }
    if (episodeNumber !== undefined && (!Number.isInteger(episodeNumber) || episodeNumber <= 0)) {
      return { valid: false, error: 'Episode number must be a positive integer.' };
    }
  }

  if (raw.password !== undefined && typeof raw.password === 'string' && raw.password.length > 100) {
    return { valid: false, error: 'Room password cannot exceed 100 characters.' };
  }

  return {
    valid: true,
    data: {
      partyName: sanitizeText(raw.partyName, 80) || `${hostName}'s Cinema Room`,
      description: sanitizeText(raw.description, 300) || undefined,
      content: {
        id: Number(raw.content.id) || tmdbId,
        tmdbId,
        type,
        title,
        posterPath: sanitizeTmdbImage(raw.content.posterPath),
        backdropPath: sanitizeTmdbImage(raw.content.backdropPath),
        overview: sanitizeText(raw.content.overview, 600),
        releaseDate: sanitizeText(raw.content.releaseDate, 32),
        year: Number.isFinite(Number(raw.content.year)) ? Number(raw.content.year) : undefined,
        rating: Number.isFinite(Number(raw.content.rating)) ? Number(raw.content.rating) : undefined,
        certification: sanitizeText(raw.content.certification, 24) || undefined
      },
      host: {
        participantId: normalizeRoomCodeOrId(hostRaw.participantId) || undefined,
        profileId: normalizeRoomCodeOrId(hostRaw.profileId) || undefined,
        name: hostName,
        avatar: sanitizeAvatarUrl(hostRaw.avatar),
        isGuest: hostRaw.isGuest !== false,
        maxAgeBand: isValidAgeBand(hostRaw.maxAgeBand) ? hostRaw.maxAgeBand : undefined,
        ratingRegion: sanitizeText(hostRaw.ratingRegion, 8) || undefined
      },
      privacy: raw.privacy === 'public' ? 'public' : 'private',
      password: typeof raw.password === 'string' && raw.password.trim() ? raw.password.trim() : undefined,
      server:
        typeof raw.server === 'string' && raw.server.trim()
          ? raw.server.trim().toLowerCase()
          : getDefaultWatchPartyProvider(),
      seasonNumber: type === 'tv' ? seasonNumber || 1 : undefined,
      episodeNumber: type === 'tv' ? episodeNumber || 1 : undefined,
      hostApprovalRequired: Boolean(raw.hostApprovalRequired),
      globalMicAllowed: raw.globalMicAllowed !== false,
      globalCameraAllowed: raw.globalCameraAllowed !== false,
      followersCanControlPlayback: Boolean(raw.followersCanControlPlayback),
      lockWhenStarted: Boolean(raw.lockWhenStarted),
      autoFullscreenOnJoin: Boolean(raw.autoFullscreenOnJoin),
      maxParticipants: Number.isFinite(Number(raw.maxParticipants))
        ? Math.max(2, Math.min(1000, Math.floor(Number(raw.maxParticipants))))
        : undefined
    }
  };
}

export function validateJoinRoomInput(body: unknown): { valid: true; data: JoinRoomInput } | { valid: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Join request payload must be a JSON object.' };
  }
  const raw = body as Record<string, any>;
  const name = normalizeDisplayName(raw.name, 'Guest Viewer');
  const rawInvite = typeof raw.inviteToken === 'string' ? raw.inviteToken.trim().slice(0, 128) : undefined;
  return {
    valid: true,
    data: {
      participantId: normalizeRoomCodeOrId(raw.participantId) || undefined,
      profileId: normalizeRoomCodeOrId(raw.profileId) || undefined,
      name,
      avatar: sanitizeAvatarUrl(raw.avatar),
      isGuest: raw.isGuest !== false,
      password: typeof raw.password === 'string' ? raw.password.trim() : undefined,
      inviteToken: rawInvite && /^[a-zA-Z0-9_-]{8,128}$/.test(rawInvite) ? rawInvite : undefined,
      maxAgeBand: isValidAgeBand(raw.maxAgeBand) ? raw.maxAgeBand : undefined,
      ratingRegion: sanitizeText(raw.ratingRegion, 8) || undefined
    }
  };
}

export function clampPlaybackTime(rawTime: unknown): number {
  const num = Number(rawTime);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.min(86400, num);
}

export function clampPlaybackRate(rawRate: unknown): number {
  const num = Number(rawRate);
  if (!Number.isFinite(num)) return 1;
  return Math.max(0.25, Math.min(2, num));
}
