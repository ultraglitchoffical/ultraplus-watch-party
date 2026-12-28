// Documented CineSRC Watch Party postMessage protocol contract & origin security helpers
// Shared specification matching src/services/playback/CineSRCWatchPartyAdapter.ts on the ULTRA+ frontend.
// Does NOT integrate CineSRC's own /party system — coordination stays strictly on ultra-watch-party-server.

export const CINESRC_TRUSTED_ORIGIN = 'https://cinesrc.st';

export const CINESRC_SUPPORTED_COMMANDS = [
  'play',
  'pause',
  'seek',
  'getCurrentTime',
  'getDuration',
  'getPaused',
  'setVolume',
  'setMuted',
  'setPlaybackRate'
] as const;

export type CineSRCCommand = (typeof CINESRC_SUPPORTED_COMMANDS)[number];

export const CINESRC_SUPPORTED_EVENTS = [
  'cinesrc:ready',
  'cinesrc:play',
  'cinesrc:pause',
  'cinesrc:timeupdate',
  'cinesrc:seeking',
  'cinesrc:seeked',
  'cinesrc:ended',
  'cinesrc:loadedmetadata',
  'cinesrc:nextepisode',
  'cinesrc:error',
  'cinesrc:response'
] as const;

export type CineSRCEventType = (typeof CINESRC_SUPPORTED_EVENTS)[number];

export function isTrustedCineSRCOrigin(origin: string | undefined | null): boolean {
  return origin === CINESRC_TRUSTED_ORIGIN;
}

export function buildCineSRCEmbedUrl(params: {
  tmdbId: number;
  type: 'movie' | 'tv';
  seasonNumber?: number;
  episodeNumber?: number;
  autoplay?: boolean;
  autonext?: boolean;
  resumeSeconds?: number;
  disableContinuePrompt?: boolean;
}): string {
  const {
    tmdbId,
    type,
    seasonNumber = 1,
    episodeNumber = 1,
    autoplay = true,
    autonext = true,
    resumeSeconds,
    disableContinuePrompt = true
  } = params;

  const base =
    type === 'tv'
      ? `${CINESRC_TRUSTED_ORIGIN}/embed/tv/${tmdbId}?s=${Math.max(0, Math.floor(seasonNumber))}&e=${Math.max(1, Math.floor(episodeNumber))}`
      : `${CINESRC_TRUSTED_ORIGIN}/embed/movie/${tmdbId}`;

  const url = new URL(base);
  if (!autoplay) url.searchParams.set('autoplay', 'false');
  if (type === 'tv' && !autonext) url.searchParams.set('autonext', 'false');
  if (disableContinuePrompt) url.searchParams.set('continueprompt', 'false');
  if (typeof resumeSeconds === 'number' && Number.isFinite(resumeSeconds) && resumeSeconds >= 5) {
    url.searchParams.set('t', String(Math.floor(resumeSeconds)));
  }
  return url.toString();
}

export function clampPlaybackDuration(rawDuration: unknown): number | undefined {
  if (rawDuration === undefined || rawDuration === null) return undefined;
  const num = Number(rawDuration);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.min(86400 * 3, num);
}
