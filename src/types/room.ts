export type WatchPartyPrivacy = 'public' | 'private';
export type WatchPartyStatus = 'SCHEDULED' | 'OPEN' | 'LIVE' | 'LOCKED' | 'ENDED' | 'CANCELLED' | 'EXPIRED';
export type UltraAgeBand = 'G' | '7+' | '13+' | '16+' | '18+';

export interface WatchPartyContentSummary {
  id: number;
  tmdbId: number;
  type: 'movie' | 'tv';
  title: string;
  posterPath: string | null;
  backdropPath: string | null;
  overview?: string;
  releaseDate?: string;
  year?: number;
  rating?: number;
  certification?: string;
}

export type WatchPartyRoomTheme = 'midnight' | 'cinema' | 'aurora' | 'minimal' | 'cosmic' | 'velvet';
export type WatchPartySoundboardPermission = 'everyone' | 'hosts_only' | 'disabled';

export interface WatchPartyPermissions {
  globalMicAllowed: boolean;
  globalCameraAllowed: boolean;
  hostApprovalRequired: boolean;
  followersCanControlPlayback: boolean;
  soundboardPermission?: WatchPartySoundboardPermission;
}

export interface WatchPartyPlaybackState {
  playing: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  seasonNumber?: number;
  episodeNumber?: number;
  updatedAt: number;
  serverUpdatedAt: number;
  updatedBy: string;
  updatedById: string;
  revision: number;
  commandId: string;
  providerId: 'cinesrc' | 'vidzen' | 'moviesapi';
  selectedServer: 'cinesrc' | 'vidzen' | 'moviesapi';
}

export interface WatchPartyChatReplyRef {
  messageId: string;
  senderName: string;
  preview: string;
}

export interface WatchPartyCustomEmojiToken {
  id?: string;
  shortcode: string;
  imageUrl: string;
  name?: string;
  animated?: boolean;
}

export interface WatchPartyChatMessage {
  id: string;
  senderId: string;
  senderSupabaseUserId?: string;
  senderProfileId?: string;
  senderName: string;
  senderAvatar?: string;
  isHost: boolean;
  isCoHost?: boolean;
  isGuest?: boolean;
  message: string;
  messageType?: 'chat' | 'system';
  isSpoiler?: boolean;
  replyTo?: WatchPartyChatReplyRef;
  customEmojis?: WatchPartyCustomEmojiToken[];
  createdAt: string;
}

export interface WatchPartyActivityLog {
  id: string;
  text: string;
  timestamp: string;
  type: 'join' | 'leave' | 'playback' | 'status' | 'permission' | 'system';
}

export interface WatchPartyQueueItem {
  id: string;
  contentId: string;
  tmdbId: number;
  title: string;
  posterPath?: string | null;
  backdropPath?: string | null;
  type: 'movie' | 'tv';
  year?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  suggestedBy: string;
  suggestedById: string;
  votes: string[];
  createdAt: string;
}

export interface WatchPartyParticipantRecord {
  id: string;
  profileId: string;
  supabaseUserId?: string;
  isGuest: boolean;
  name: string;
  avatar?: string;
  role: 'host' | 'cohost' | 'participant';
  isHost: boolean;
  isCoHost?: boolean;
  joinedAt: string;
  lastSeenAt: number;
  socketId?: string | null;
  status: 'connected' | 'waiting_approval' | 'reconnecting' | 'out_of_sync';
  isMuted: boolean;
  isCameraOn: boolean;
  isScreenSharing?: boolean;
  isSpeaking: boolean;
  micAllowedByHost: boolean;
  cameraAllowedByHost: boolean;
  currentPlaybackTime?: number;
  maxAgeBand?: UltraAgeBand;
  ratingRegion?: string;
}

export interface WatchPartySettings {
  allowLateJoin: boolean;
  lockWhenStarted: boolean;
  voiceAvailable: boolean;
  videoAvailable: boolean;
  chatAvailable: boolean;
  publicDiscovery: boolean;
  autoFullscreenOnJoin?: boolean;
  soundboardsEnabled?: boolean;
  soundboardPermission?: WatchPartySoundboardPermission;
  soundboardCooldownSeconds?: number;
  roomTheme?: WatchPartyRoomTheme;
  customCode: string;
  customLink: string;
  defaultServer: 'cinesrc' | 'vidzen' | 'moviesapi';
  permissions: WatchPartyPermissions;
  maxParticipants: number;
  hasPassword?: boolean;
  effectiveMaxAgeBand?: UltraAgeBand;
  queue: WatchPartyQueueItem[];
}

export interface WatchPartyRoomInternal {
  id: string;
  roomCode: string;
  partyName: string;
  description?: string;
  hostId: string;
  hostSupabaseUserId?: string;
  hostProfileId: string;
  hostName: string;
  hostAvatar?: string;
  hostIsGuest?: boolean;
  content: WatchPartyContentSummary;
  privacy: WatchPartyPrivacy;
  status: WatchPartyStatus;
  passwordHash?: string | null;
  effectiveMaxAgeBand?: UltraAgeBand;
  scheduledTime?: string | null;
  startedAt?: string | null;
  lockedAt?: string | null;
  endedAt?: string | null;
  settings: WatchPartySettings;
  participants: WatchPartyParticipantRecord[];
  waitingRoom: WatchPartyParticipantRecord[];
  bannedIds: string[];
  playbackState: WatchPartyPlaybackState;
  chat: WatchPartyChatMessage[];
  activityLog: WatchPartyActivityLog[];
  selectedServer: 'cinesrc' | 'vidzen' | 'moviesapi';
  createdAt: string;
  updatedAt: string;
  lastActivityAt: number;
  lastActiveAt: number;
  emptySince?: number | null;
  expiredAt?: string | null;
  expirationReason?: string | null;
  expiresAt: number;
}

export interface WatchPartyPublicSummary {
  id: string;
  roomCode: string;
  customCode: string;
  customLink: string;
  partyName: string;
  hostName: string;
  hostAvatar?: string;
  content: WatchPartyContentSummary;
  privacy: WatchPartyPrivacy;
  status: WatchPartyStatus;
  hasPassword: boolean;
  participantCount: number;
  maxParticipants: number;
  selectedServer: 'cinesrc' | 'vidzen' | 'moviesapi';
  effectiveMaxAgeBand?: UltraAgeBand;
  playbackState: {
    playing: boolean;
    seasonNumber?: number;
    episodeNumber?: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface WatchPartyDirectorySummary {
  totalRoomsOnline: number;
  totalPeopleWatching: number;
}

export interface WatchPartyRoomSnapshot {
  id: string;
  roomCode: string;
  partyName: string;
  hostId: string;
  hostProfileId: string;
  hostName: string;
  hostAvatar?: string;
  content: WatchPartyContentSummary;
  privacy: WatchPartyPrivacy;
  status: WatchPartyStatus;
  hasPassword: boolean;
  participantCount?: number;
  effectiveMaxAgeBand?: UltraAgeBand;
  scheduledTime?: string | null;
  startedAt?: string | null;
  lockedAt?: string | null;
  endedAt?: string | null;
  settings: WatchPartySettings;
  participants: WatchPartyParticipantRecord[];
  waitingRoom: WatchPartyParticipantRecord[];
  playbackState: WatchPartyPlaybackState;
  chat: WatchPartyChatMessage[];
  activityLog: WatchPartyActivityLog[];
  customLink: string;
  customCode: string;
  selectedServer: 'cinesrc' | 'vidzen' | 'moviesapi';
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: number;
  lastActiveAt?: number;
  expiredAt?: string | null;
  expirationReason?: string | null;
}

export interface ProviderCapability {
  id: string;
  name: string;
  baseUrl: string;
  role?: 'primary' | 'fallback' | 'legacy' | 'unsupported';
  isDefault?: boolean;
  supportsWatchPartySync: boolean;
  supportsPlayPause: boolean;
  supportsSeek: boolean;
  supportsTimeUpdates: boolean;
  supportsDuration: boolean;
  supportsEpisodeTransitions: boolean;
  supportsPlayerCommands: boolean;
  trustedOrigin?: string;
  supportedCommands?: string[];
  supportedEvents?: string[];
  verificationStatus:
    | 'adapter_implemented_external_unverified'
    | 'continue_watching_only_not_watch_party_verified'
    | 'unsupported_for_watch_party';
  notes: string;
}

export interface WatchPartyInvitationSummary {
  id: string;
  partyId: string;
  invitedEmail?: string | null;
  invitedProfileId?: string | null;
  tokenPrefix: string;
  status: 'active' | 'accepted' | 'revoked' | 'expired';
  role: 'participant' | 'cohost';
  maxUses: number;
  usesCount: number;
  expiresAt: string;
  createdAt: string;
}

export interface WatchPartyReportSummary {
  id: string;
  partyId: string;
  reportedParticipantId?: string | null;
  reportedName?: string | null;
  reporterParticipantId?: string | null;
  reporterName?: string | null;
  reason: string;
  category: string;
  details?: string | null;
  status: string;
  createdAt: string;
}

export interface WatchPartyAdminRoomSummary {
  id: string;
  roomCode: string;
  partyName: string;
  hostId: string;
  hostName: string;
  hostSupabaseUserId?: string;
  hostIsGuest: boolean;
  privacy: WatchPartyPrivacy;
  status: WatchPartyStatus;
  participantCount: number;
  waitingCount: number;
  maxParticipants: number;
  selectedServer: 'cinesrc' | 'vidzen' | 'moviesapi';
  content: WatchPartyContentSummary;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: number;
  lastActiveAt: number;
  emptySince?: number | null;
  expiredAt?: string | null;
  expirationReason?: string | null;
  expiresAt: number;
  inactivityElapsedMs: number;
  timeRemainingMs: number | null;
  isAbandoned: boolean;
  isEligibleForCleanup: boolean;
}

export type WatchPartyCleanupTriggerSource = 'scheduled' | 'manual' | 'cron';
export type WatchPartyCleanupAction =
  | 'expired_inactive'
  | 'manual_delete'
  | 'abandoned_cleanup'
  | 'ttl_expired'
  | 'retry_failed'
  | 'sweep_summary';

export interface WatchPartyCleanupLogEntry {
  id: string;
  runId: string;
  triggerSource: WatchPartyCleanupTriggerSource;
  triggeredByUserId?: string | null;
  triggeredByEmail?: string | null;
  partyId?: string | null;
  roomCode?: string | null;
  partyName?: string | null;
  action: WatchPartyCleanupAction;
  status: 'success' | 'failed' | 'skipped';
  reason?: string | null;
  participantsAtCheck: number;
  retryCount: number;
  details?: Record<string, unknown>;
  createdAt: string;
}

export interface WatchPartyCleanupRunResult {
  ok: boolean;
  runId: string;
  triggerSource: WatchPartyCleanupTriggerSource;
  skippedConcurrent: boolean;
  checkedCount: number;
  expiredCount: number;
  deletedCount: number;
  failedCount: number;
  retriedCount: number;
  expiredRoomIds: string[];
  errors: Array<{ roomId: string; message: string; retryCount: number }>;
  startedAt: string;
  finishedAt: string;
}


