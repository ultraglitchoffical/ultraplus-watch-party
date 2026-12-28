import { getEnvironment } from './environment.js';
import {
  CINESRC_SUPPORTED_COMMANDS,
  CINESRC_SUPPORTED_EVENTS,
  CINESRC_TRUSTED_ORIGIN
} from '../services/playback/cinesrcProtocol.js';
import { ProviderCapability } from '../types/room.js';

export type SupportedWatchPartyProviderId = 'cinesrc' | 'vidzen' | 'moviesapi';

function buildProviderRegistry(): Record<string, ProviderCapability> {
  const cinesrcEnabled = getEnvironment().cinesrcWatchPartySync;

  return {
    cinesrc: {
      id: 'cinesrc',
      name: 'CineSRC',
      baseUrl: CINESRC_TRUSTED_ORIGIN,
      role: cinesrcEnabled ? 'primary' : 'unsupported',
      isDefault: cinesrcEnabled,
      supportsWatchPartySync: cinesrcEnabled,
      supportsPlayPause: cinesrcEnabled,
      supportsSeek: cinesrcEnabled,
      supportsTimeUpdates: true,
      supportsDuration: true,
      supportsEpisodeTransitions: true,
      supportsPlayerCommands: cinesrcEnabled,
      trustedOrigin: CINESRC_TRUSTED_ORIGIN,
      supportedCommands: cinesrcEnabled ? [...CINESRC_SUPPORTED_COMMANDS] : [],
      supportedEvents: cinesrcEnabled ? [...CINESRC_SUPPORTED_EVENTS] : [],
      verificationStatus: cinesrcEnabled
        ? 'adapter_implemented_external_unverified'
        : 'continue_watching_only_not_watch_party_verified',
      notes: cinesrcEnabled
        ? 'Primary Watch Party sync provider (CINESRC_WATCH_PARTY_SYNC=true). Bidirectional postMessage adapter implemented for https://cinesrc.st with strict origin/source validation, ready-queue buffering, echo-loop suppression, 3-tier drift correction, and TV episode sync. Third-party iframe runtime execution requires live two-session browser verification.'
        : 'CineSRC Watch Party sync disabled via CINESRC_WATCH_PARTY_SYNC=false; new rooms automatically fall back to VidZen.'
    },
    vidzen: {
      id: 'vidzen',
      name: 'VidZen',
      baseUrl: 'https://vidzen.fun',
      role: cinesrcEnabled ? 'fallback' : 'primary',
      isDefault: !cinesrcEnabled,
      supportsWatchPartySync: true,
      supportsPlayPause: true,
      supportsSeek: true,
      supportsTimeUpdates: true,
      supportsDuration: true,
      supportsEpisodeTransitions: false,
      supportsPlayerCommands: true,
      trustedOrigin: 'https://vidzen.fun',
      verificationStatus: 'adapter_implemented_external_unverified',
      notes: cinesrcEnabled
        ? 'Secondary fallback Watch Party sync provider. Bidirectional postMessage adapter (play, pause, seek, getStatus, PLAYER_EVENT) implemented for https://vidzen.fun. Existing VidZen rooms retain VidZen unless the host changes provider.'
        : 'Active default fallback Watch Party sync provider while CINESRC_WATCH_PARTY_SYNC is disabled.'
    },
    moviesapi: {
      id: 'moviesapi',
      name: 'MoviesAPI.to',
      baseUrl: 'https://moviesapi.to',
      role: 'legacy',
      isDefault: false,
      supportsWatchPartySync: true,
      supportsPlayPause: true,
      supportsSeek: true,
      supportsTimeUpdates: true,
      supportsDuration: true,
      supportsEpisodeTransitions: false,
      supportsPlayerCommands: true,
      trustedOrigin: 'https://moviesapi.to',
      verificationStatus: 'adapter_implemented_external_unverified',
      notes:
        'Legacy Watch Party sync provider retained for compatibility with existing rooms created on https://moviesapi.to.'
    },
    cinezo: {
      id: 'cinezo',
      name: 'Cinezo',
      baseUrl: 'https://player.cinezo.live',
      role: 'unsupported',
      isDefault: false,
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
}

export function getDefaultWatchPartyProvider(): SupportedWatchPartyProviderId {
  return getEnvironment().cinesrcWatchPartySync ? 'cinesrc' : 'vidzen';
}

export function isSupportedWatchPartyProvider(id?: string): id is SupportedWatchPartyProviderId {
  if (!id) return false;
  const normalized = id.trim().toLowerCase();
  if (normalized === 'cinesrc') {
    return getEnvironment().cinesrcWatchPartySync;
  }
  return normalized === 'vidzen' || normalized === 'moviesapi';
}

export function getProviderCapability(id: string): ProviderCapability | undefined {
  return buildProviderRegistry()[id.trim().toLowerCase()];
}

export function listProviderCapabilities(): ProviderCapability[] {
  return Object.values(buildProviderRegistry());
}
