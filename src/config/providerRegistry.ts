import { ProviderCapability } from '../types/room.js';

export const PROVIDER_CAPABILITY_REGISTRY: Record<string, ProviderCapability> = {
  vidzen: {
    id: 'vidzen',
    name: 'VidZen',
    baseUrl: 'https://vidzen.fun',
    supportsWatchPartySync: true,
    supportsPlayPause: true,
    supportsSeek: true,
    supportsTimeUpdates: true,
    supportsDuration: true,
    supportsEpisodeTransitions: false,
    supportsPlayerCommands: true,
    verificationStatus: 'adapter_implemented_external_unverified',
    notes:
      'Bidirectional postMessage adapter (play, pause, seek, getStatus, PLAYER_EVENT) implemented for https://vidzen.fun. Runtime execution depends on third-party iframe behavior in live browser sessions.'
  },
  moviesapi: {
    id: 'moviesapi',
    name: 'MoviesAPI.to',
    baseUrl: 'https://moviesapi.to',
    supportsWatchPartySync: true,
    supportsPlayPause: true,
    supportsSeek: true,
    supportsTimeUpdates: true,
    supportsDuration: true,
    supportsEpisodeTransitions: false,
    supportsPlayerCommands: true,
    verificationStatus: 'adapter_implemented_external_unverified',
    notes:
      'Bidirectional postMessage adapter (play, pause, seek, getStatus, source: moviesapi-player) implemented for https://moviesapi.to. Runtime execution depends on third-party iframe behavior in live browser sessions.'
  },
  cinesrc: {
    id: 'cinesrc',
    name: 'Cinesrc',
    baseUrl: 'https://cinesrc.st',
    supportsWatchPartySync: false,
    supportsPlayPause: false,
    supportsSeek: false,
    supportsTimeUpdates: true,
    supportsDuration: true,
    supportsEpisodeTransitions: true,
    supportsPlayerCommands: false,
    verificationStatus: 'continue_watching_only_not_watch_party_verified',
    notes:
      'CineSRC emits Continue Watching playback telemetry, but is intentionally marked unsupported for Watch Party multi-user room sync in this release.'
  },
  cinezo: {
    id: 'cinezo',
    name: 'Cinezo',
    baseUrl: 'https://player.cinezo.live',
    supportsWatchPartySync: false,
    supportsPlayPause: false,
    supportsSeek: false,
    supportsTimeUpdates: false,
    supportsDuration: false,
    supportsEpisodeTransitions: false,
    supportsPlayerCommands: false,
    verificationStatus: 'unsupported_for_watch_party',
    notes:
      'Cinezo is enabled for solo ULTRA+ viewing, not synchronized Watch Party rooms.'
  }
};

export type SupportedWatchPartyProviderId = 'vidzen' | 'moviesapi';

export function isSupportedWatchPartyProvider(id?: string): id is SupportedWatchPartyProviderId {
  if (!id) return false;
  const normalized = id.trim().toLowerCase();
  return normalized === 'vidzen' || normalized === 'moviesapi';
}

export function getProviderCapability(id: string): ProviderCapability | undefined {
  return PROVIDER_CAPABILITY_REGISTRY[id.trim().toLowerCase()];
}

export function listProviderCapabilities(): ProviderCapability[] {
  return Object.values(PROVIDER_CAPABILITY_REGISTRY);
}
