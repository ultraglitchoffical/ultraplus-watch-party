import { getEnvironment } from '../config/environment.js';
import {
  getDefaultWatchPartyProvider,
  isSupportedWatchPartyProvider
} from '../config/providerRegistry.js';
import { clampPlaybackDuration } from './playback/cinesrcProtocol.js';
import {
  AuthenticatedMemberContext,
  CreateRoomInput,
  JoinRoomInput
} from '../types/participant.js';
import {
  WatchPartyAdminRoomSummary,
  WatchPartyChatMessage,
  WatchPartyChatReplyRef,
  WatchPartyCustomEmojiToken,
  WatchPartyInvitationSummary,
  WatchPartyParticipantRecord,
  WatchPartyPermissions,
  WatchPartyPublicSummary,
  WatchPartyQueueItem,
  WatchPartyReportSummary,
  WatchPartyRoomInternal,
  WatchPartyRoomSnapshot,
  WatchPartyRoomTheme,
  WatchPartySoundboardPermission
} from '../types/room.js';
import {
  PlaybackCommandInput,
  PlaybackSyncEventPayload,
  QuickReactionBroadcast,
  SoundboardPlayBroadcast
} from '../types/events.js';
import {
  generateEntityId,
  generateParticipantId,
  generateRoomCode,
  generateRoomId,
  generateUuid,
  hashRoomPassword,
  isValidUuid,
  verifyRoomPassword
} from '../utils/identifiers.js';
import {
  clampPlaybackRate,
  clampPlaybackTime,
  computeStrictestAgeBand,
  normalizeDisplayName,
  sanitizeText
} from '../utils/validation.js';
import { IRoomStore } from './roomStore.js';
import { SupabaseWatchPartyRepository, supabaseWatchPartyRepository } from './supabaseRepository.js';
import { issueRoomSessionToken } from './tokenService.js';

export type RoomServiceEventListener = {
  onHostChanged?: (payload: {
    roomId: string;
    newHostId: string;
    newHostName: string;
    previousHostId: string;
    reason: 'transferred' | 'host_disconnected_grace_expired' | 'host_left';
    snapshot: WatchPartyRoomSnapshot;
  }) => void;
  onRoomEnded?: (payload: { roomId: string; reason: string }) => void;
  onPublicDirectoryChanged?: () => void;
};

export class RoomService {
  private hostGraceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private participantGraceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private lastPlaybackPersistAt: Map<string, number> = new Map();
  private recentCommandIds: Map<string, string[]> = new Map();
  private soundboardCooldowns: Map<string, number> = new Map();
  private roomLocks: Map<string, Promise<unknown>> = new Map();
  private expiredTombstones: Map<
    string,
    {
      id: string;
      roomCode: string;
      partyName: string;
      hostName: string;
      hostSupabaseUserId?: string;
      hostIsGuest: boolean;
      privacy: WatchPartyRoomInternal['privacy'];
      status: 'EXPIRED' | 'ENDED';
      content: WatchPartyRoomInternal['content'];
      selectedServer: WatchPartyRoomInternal['selectedServer'];
      maxParticipants: number;
      createdAt: string;
      updatedAt: string;
      lastActivityAt: number;
      lastActiveAt: number;
      expiredAt: string;
      expirationReason: string;
      expiresAt: number;
    }
  > = new Map();
  private listeners: RoomServiceEventListener = {};

  constructor(
    private readonly store: IRoomStore,
    private readonly repository: SupabaseWatchPartyRepository = supabaseWatchPartyRepository
  ) {}

  private touchPresence(room: WatchPartyRoomInternal, now = Date.now()): void {
    room.lastActiveAt = now;
    if (room.participants.length > 0) {
      const env = getEnvironment();
      room.expiresAt = Math.max(room.expiresAt, now + env.roomTtlMs);
    }
  }

  private touchMeaningfulActivity(room: WatchPartyRoomInternal, now = Date.now()): void {
    room.lastActivityAt = now;
    room.lastActiveAt = now;
    if (room.participants.length > 0) {
      const env = getEnvironment();
      room.expiresAt = Math.max(room.expiresAt, now + env.roomTtlMs);
    }
  }

  private recordExpiredTombstone(
    room: WatchPartyRoomInternal,
    status: 'EXPIRED' | 'ENDED',
    expiredAt: string,
    reason: string
  ): void {
    if (this.expiredTombstones.size >= 500) {
      const firstKey = this.expiredTombstones.keys().next().value;
      if (firstKey) this.expiredTombstones.delete(firstKey);
    }
    this.expiredTombstones.set(room.id, {
      id: room.id,
      roomCode: room.roomCode,
      partyName: room.partyName,
      hostName: room.hostName,
      hostSupabaseUserId: room.hostSupabaseUserId,
      hostIsGuest: Boolean(room.hostIsGuest),
      privacy: room.privacy,
      status,
      content: room.content,
      selectedServer: room.selectedServer,
      maxParticipants: room.settings.maxParticipants,
      createdAt: room.createdAt,
      updatedAt: expiredAt,
      lastActivityAt: room.lastActivityAt,
      lastActiveAt: room.lastActiveAt || room.lastActivityAt,
      expiredAt,
      expirationReason: reason,
      expiresAt: room.expiresAt
    });
  }

  private findTombstoneByCodeOrId(codeOrId: string) {
    const clean = codeOrId.trim();
    if (!clean) return null;
    const direct = this.expiredTombstones.get(clean);
    if (direct) return direct;
    const upper = clean.toUpperCase();
    for (const entry of this.expiredTombstones.values()) {
      if (entry.roomCode.toUpperCase() === upper) return entry;
    }
    return null;
  }

  private async withRoomLock<T>(roomKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.roomLocks.get(roomKey) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = prev.catch(() => undefined).then(() => current);
    this.roomLocks.set(roomKey, nextChain);
    await prev.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.roomLocks.get(roomKey) === nextChain) {
        this.roomLocks.delete(roomKey);
      }
    }
  }

  setEventListeners(listeners: RoomServiceEventListener): void {
    this.listeners = listeners;
  }

  clearAllTimers(): void {
    this.hostGraceTimers.forEach((timer) => clearTimeout(timer));
    this.hostGraceTimers.clear();
    this.participantGraceTimers.forEach((timer) => clearTimeout(timer));
    this.participantGraceTimers.clear();
  }

  /**
   * Resolves a room from active memory/Redis store, transparently rehydrating from Supabase PostgreSQL on cache miss.
   */
  async getRoomOrLoad(codeOrId: string): Promise<WatchPartyRoomInternal | null> {
    const cached = await this.store.getByCodeOrId(codeOrId);
    if (cached) return cached;

    if (!this.repository.isEnabled()) return null;
    const loaded = await this.repository.loadRoomByCodeOrId(codeOrId);
    if (!loaded) return null;

    await this.store.save(loaded);
    return loaded;
  }

  toSnapshot(room: WatchPartyRoomInternal): WatchPartyRoomSnapshot {
    return {
      id: room.id,
      roomCode: room.roomCode,
      partyName: room.partyName,
      hostId: room.hostId,
      hostProfileId: room.hostProfileId,
      hostName: room.hostName,
      hostAvatar: room.hostAvatar,
      content: room.content,
      privacy: room.privacy,
      status: room.status,
      hasPassword: Boolean(room.passwordHash),
      participantCount: room.participants.length,
      effectiveMaxAgeBand: room.effectiveMaxAgeBand,
      scheduledTime: room.scheduledTime || null,
      startedAt: room.startedAt || null,
      lockedAt: room.lockedAt || null,
      endedAt: room.endedAt || null,
      settings: {
        ...room.settings,
        hasPassword: Boolean(room.passwordHash)
      },
      participants: room.participants.map(({ socketId: _sid, supabaseUserId: _uid, ...rest }) => ({
        ...rest
      })),
      waitingRoom: room.waitingRoom.map(({ socketId: _sid, supabaseUserId: _uid, ...rest }) => ({
        ...rest
      })),
      playbackState: { ...room.playbackState },
      chat: room.chat.slice(-100).map(({ senderSupabaseUserId: _suid, senderProfileId: _spid, ...msg }) => ({
        ...msg
      })),
      activityLog: room.activityLog.slice(-50),
      customLink: room.settings.customLink,
      customCode: room.roomCode,
      selectedServer: room.selectedServer,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      lastActivityAt: room.lastActivityAt,
      lastActiveAt: room.lastActiveAt,
      expiredAt: room.expiredAt || null,
      expirationReason: room.expirationReason || null
    };
  }

  toPublicSummary(room: WatchPartyRoomInternal): WatchPartyPublicSummary {
    return {
      id: room.id,
      roomCode: room.roomCode,
      customCode: room.roomCode,
      customLink: room.settings.customLink,
      partyName: room.partyName,
      hostName: room.hostName,
      hostAvatar: room.hostAvatar,
      content: room.content,
      privacy: room.privacy,
      status: room.status,
      hasPassword: Boolean(room.passwordHash),
      participantCount: room.participants.filter((p) => p.status === 'connected').length || room.participants.length,
      maxParticipants: room.settings.maxParticipants,
      selectedServer: room.selectedServer,
      effectiveMaxAgeBand: room.effectiveMaxAgeBand,
      playbackState: {
        playing: room.playbackState.playing,
        seasonNumber: room.playbackState.seasonNumber,
        episodeNumber: room.playbackState.episodeNumber
      },
      createdAt: room.createdAt,
      updatedAt: room.updatedAt
    };
  }

  async listPublicRooms(): Promise<WatchPartyPublicSummary[]> {
    const storeRooms = await this.store.listPublic();
    const byId = new Map<string, WatchPartyRoomInternal>();
    for (const r of storeRooms) {
      byId.set(r.id, r);
    }

    if (this.repository.isEnabled()) {
      const dbRooms = await this.repository.listActivePublicRooms();
      for (const r of dbRooms) {
        if (!byId.has(r.id)) {
          byId.set(r.id, r);
          await this.store.save(r);
        }
      }
    }

    return Array.from(byId.values())
      .filter(
        (r) =>
          r.privacy === 'public' &&
          r.status !== 'ENDED' &&
          r.status !== 'CANCELLED' &&
          r.status !== 'EXPIRED'
      )
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, 100)
      .map((r) => this.toPublicSummary(r));
  }

  getPublicDirectorySummary(rooms: WatchPartyPublicSummary[]): {
    totalRoomsOnline: number;
    totalPeopleWatching: number;
  } {
    return {
      totalRoomsOnline: rooms.length,
      totalPeopleWatching: rooms.reduce((sum, room) => sum + Math.max(0, Number(room.participantCount || 0)), 0)
    };
  }

  async getPreviewByCodeOrId(codeOrId: string): Promise<{
    exists: boolean;
    expired?: boolean;
    expiredAt?: string | null;
    expirationReason?: string | null;
    id?: string;
    roomCode?: string;
    partyName?: string;
    hostName?: string;
    privacy?: 'public' | 'private';
    status?: string;
    hasPassword?: boolean;
    participantCount?: number;
    maxParticipants?: number;
    selectedServer?: string;
    effectiveMaxAgeBand?: string;
    content?: WatchPartyRoomInternal['content'];
    playbackState?: {
      playing: boolean;
      seasonNumber?: number;
      episodeNumber?: number;
    };
    permissions?: WatchPartyPermissions;
  }> {
    const room = await this.getRoomOrLoad(codeOrId);
    if (!room) {
      const tombstone = this.findTombstoneByCodeOrId(codeOrId);
      if (tombstone) {
        return {
          exists: true,
          expired: true,
          expiredAt: tombstone.expiredAt,
          expirationReason: tombstone.expirationReason,
          id: tombstone.id,
          roomCode: tombstone.roomCode,
          partyName: tombstone.partyName,
          hostName: tombstone.hostName,
          privacy: tombstone.privacy,
          status: tombstone.status,
          participantCount: 0,
          maxParticipants: tombstone.maxParticipants,
          selectedServer: tombstone.selectedServer,
          content: tombstone.content
        };
      }
      return { exists: false };
    }

    const isExpiredOrEnded =
      room.status === 'EXPIRED' || room.status === 'ENDED' || room.status === 'CANCELLED';

    return {
      exists: true,
      expired: isExpiredOrEnded,
      expiredAt: room.expiredAt || room.endedAt || null,
      expirationReason:
        room.expirationReason ||
        (room.status === 'EXPIRED'
          ? 'This Watch Party room automatically expired after 24 hours of inactivity.'
          : room.status === 'ENDED'
          ? 'This Watch Party room has ended.'
          : null),
      id: room.id,
      roomCode: room.roomCode,
      partyName: room.partyName,
      hostName: room.hostName,
      privacy: room.privacy,
      status: room.status,
      hasPassword: Boolean(room.passwordHash),
      participantCount: room.participants.length,
      maxParticipants: room.settings.maxParticipants,
      selectedServer: room.selectedServer,
      effectiveMaxAgeBand: room.effectiveMaxAgeBand,
      content: room.content,
      playbackState: {
        playing: room.playbackState.playing,
        seasonNumber: room.playbackState.seasonNumber,
        episodeNumber: room.playbackState.episodeNumber
      },
      permissions: { ...room.settings.permissions }
    };
  }

  async createRoom(
    input: CreateRoomInput,
    verifiedMember?: AuthenticatedMemberContext | null
  ): Promise<
    | {
        ok: true;
        room: WatchPartyRoomSnapshot;
        participant: WatchPartyParticipantRecord;
        sessionToken: string;
        tokenExpiresAt: number;
      }
    | {
        ok: false;
        status: number;
        code: string;
        error: string;
      }
  > {
    if (!verifiedMember && input.host.isGuest === false) {
      return {
        ok: false,
        status: 401,
        code: 'AUTH_REQUIRED',
        error: 'Sign in with your ULTRA+ account or continue as a guest to host a Watch Party.'
      };
    }

    let verifiedProfileId = input.host.profileId;
    let verifiedProfileName: string | undefined;
    let verifiedProfileAvatar: string | undefined;
    let verifiedMaxAgeBand = input.host.maxAgeBand;
    let verifiedRegion = input.host.ratingRegion;

    if (verifiedMember) {
      const profileCheck = await this.repository.verifyAuthenticatedProfile(
        verifiedMember.userId,
        input.host.profileId
      );
      if (!profileCheck.ok) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN_PROFILE',
          error: profileCheck.error || 'Selected profile is not owned by the authenticated account.'
        };
      }
      verifiedProfileId = profileCheck.profileId || verifiedMember.userId;
      verifiedProfileName = profileCheck.resolvedName;
      verifiedProfileAvatar = profileCheck.resolvedAvatar;
      verifiedMaxAgeBand = verifiedMaxAgeBand || profileCheck.maxAgeBand;
      verifiedRegion = verifiedRegion || profileCheck.ratingRegion;
    }

    const env = getEnvironment();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    const roomId = generateRoomId();
    let roomCode = generateRoomCode();
    for (let i = 0; i < 6; i++) {
      const existing = await this.getRoomOrLoad(roomCode);
      if (!existing) break;
      roomCode = generateRoomCode();
    }

    const isGuest = !verifiedMember;
    const hostParticipantId = verifiedMember
      ? verifiedMember.userId
      : input.host.participantId && input.host.participantId.startsWith('guest_')
      ? input.host.participantId
      : generateParticipantId(true);
    const hostProfileId = verifiedMember ? verifiedProfileId || verifiedMember.userId : hostParticipantId;
    const hostName = normalizeDisplayName(
      verifiedMember ? verifiedProfileName || input.host.name : input.host.name,
      isGuest ? 'Guest Host' : 'ULTRA+ Host'
    );
    const hostAvatar = verifiedMember ? verifiedProfileAvatar || input.host.avatar : input.host.avatar;
    const normalizedInputServer = typeof input.server === 'string' ? input.server.trim().toLowerCase() : undefined;
    const server: 'cinesrc' | 'vidzen' | 'moviesapi' = isSupportedWatchPartyProvider(normalizedInputServer)
      ? normalizedInputServer
      : getDefaultWatchPartyProvider();

    const maxParticipants = input.maxParticipants
      ? Math.max(2, Math.min(env.maxRoomCapacity, input.maxParticipants))
      : env.maxRoomCapacity;

    const hostParticipant: WatchPartyParticipantRecord = {
      id: hostParticipantId,
      profileId: hostProfileId,
      supabaseUserId: verifiedMember?.userId,
      isGuest,
      name: hostName,
      avatar: hostAvatar,
      role: 'host',
      isHost: true,
      isCoHost: false,
      joinedAt: nowIso,
      lastSeenAt: now,
      status: 'connected',
      isMuted: true,
      isCameraOn: false,
      isScreenSharing: false,
      isSpeaking: false,
      micAllowedByHost: true,
      cameraAllowedByHost: true,
      maxAgeBand: verifiedMaxAgeBand,
      ratingRegion: verifiedRegion
    };

    const passwordHash = input.password ? hashRoomPassword(input.password) : null;
    const effectiveMaxAgeBand = computeStrictestAgeBand([verifiedMaxAgeBand]);

    const room: WatchPartyRoomInternal = {
      id: roomId,
      roomCode,
      partyName: input.partyName || `${hostName}'s Cinema Room`,
      description: input.description || '',
      hostId: hostParticipantId,
      hostSupabaseUserId: verifiedMember?.userId,
      hostProfileId,
      hostName,
      hostAvatar,
      hostIsGuest: isGuest,
      content: {
        id: input.content.id || input.content.tmdbId,
        tmdbId: input.content.tmdbId,
        type: input.content.type,
        title: input.content.title,
        posterPath: input.content.posterPath ?? null,
        backdropPath: input.content.backdropPath ?? null,
        overview: input.content.overview || '',
        releaseDate: input.content.releaseDate || '',
        year: input.content.year,
        rating: input.content.rating,
        certification: input.content.certification
      },
      privacy: input.privacy || 'private',
      status: 'OPEN',
      passwordHash,
      effectiveMaxAgeBand,
      scheduledTime: null,
      startedAt: null,
      lockedAt: null,
      endedAt: null,
      settings: {
        allowLateJoin: !input.lockWhenStarted,
        lockWhenStarted: Boolean(input.lockWhenStarted),
        voiceAvailable: true,
        videoAvailable: true,
        chatAvailable: true,
        publicDiscovery: input.privacy === 'public',
        autoFullscreenOnJoin: Boolean(input.autoFullscreenOnJoin),
        customCode: roomCode,
        customLink: `/watch-party/${roomCode}`,
        defaultServer: server,
        permissions: {
          globalMicAllowed: input.globalMicAllowed !== false,
          globalCameraAllowed: input.globalCameraAllowed !== false,
          hostApprovalRequired: Boolean(input.hostApprovalRequired),
          followersCanControlPlayback: Boolean(input.followersCanControlPlayback)
        },
        maxParticipants,
        hasPassword: Boolean(passwordHash),
        effectiveMaxAgeBand,
        queue: []
      },
      participants: [hostParticipant],
      waitingRoom: [],
      bannedIds: [],
      playbackState: {
        playing: false,
        currentTime: 0,
        duration: 0,
        playbackRate: 1,
        seasonNumber: input.content.type === 'tv' ? input.seasonNumber || 1 : undefined,
        episodeNumber: input.content.type === 'tv' ? input.episodeNumber || 1 : undefined,
        updatedAt: now,
        serverUpdatedAt: now,
        updatedBy: hostName,
        updatedById: hostParticipantId,
        revision: 1,
        commandId: generateEntityId('cmd'),
        providerId: server,
        selectedServer: server
      },
      chat: [
        {
          id: generateUuid(),
          senderId: 'system',
          senderName: 'ULTRA+ Cinema',
          isHost: false,
          message: `Room ${roomCode} created by ${hostName}. Sync engine ready.`,
          messageType: 'system',
          createdAt: nowIso
        }
      ],
      activityLog: [
        {
          id: generateEntityId('act'),
          text: `${hostName} created room ${roomCode}`,
          timestamp: nowIso,
          type: 'status'
        }
      ],
      selectedServer: server,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: now,
      lastActiveAt: now,
      emptySince: null,
      expiredAt: null,
      expirationReason: null,
      expiresAt: now + env.roomTtlMs
    };

    const { token, expiresAt } = issueRoomSessionToken({
      participantId: hostParticipantId,
      profileId: hostProfileId,
      roomId: room.id,
      roomCode: room.roomCode,
      role: 'host',
      isGuest,
      supabaseUserId: verifiedMember?.userId
    });

    const persistRes = await this.repository.createRoomAtomic(room, hostParticipant, token, expiresAt);
    if (!persistRes.ok) {
      return {
        ok: false,
        status: 500,
        code: persistRes.code || 'PERSISTENCE_ERROR',
        error: persistRes.error || 'Failed to persist Watch Party room to database.'
      };
    }

    await this.store.save(room);

    if (room.privacy === 'public') {
      this.listeners.onPublicDirectoryChanged?.();
    }

    return {
      ok: true,
      room: this.toSnapshot(room),
      participant: hostParticipant,
      sessionToken: token,
      tokenExpiresAt: expiresAt
    };
  }

  async joinRoom(
    codeOrId: string,
    input: JoinRoomInput,
    verifiedMember?: AuthenticatedMemberContext | null
  ): Promise<
    | {
        status: 'joined' | 'waiting_approval';
        room: WatchPartyRoomSnapshot;
        participant: WatchPartyParticipantRecord;
        sessionToken: string;
        tokenExpiresAt: number;
      }
    | {
        status:
          | 'error'
          | 'locked'
          | 'ended'
          | 'full'
          | 'password_required'
          | 'invalid_password'
          | 'invalid_invite'
          | 'banned'
          | 'unauthorized'
          | 'forbidden_profile';
        error: string;
      }
  > {
    if (!verifiedMember && input.isGuest === false) {
      return {
        status: 'unauthorized',
        error: 'Authentication is required to join as an ULTRA+ member, or switch to Guest mode.'
      };
    }

    const initialRoom = await this.getRoomOrLoad(codeOrId);
    if (!initialRoom) {
      const tombstone = this.findTombstoneByCodeOrId(codeOrId);
      if (tombstone) {
        return {
          status: 'ended',
          error:
            tombstone.expirationReason ||
            'This Watch Party room has expired due to inactivity and is no longer available.'
        };
      }
      return { status: 'error', error: 'Watch Party room not found or expired.' };
    }

    return this.withRoomLock(initialRoom.id, async () => {
      const room = await this.getRoomOrLoad(initialRoom.id);
      if (!room) {
        return { status: 'error', error: 'Watch Party room not found or expired.' };
      }

      if (room.status === 'EXPIRED') {
        return {
          status: 'ended',
          error:
            room.expirationReason ||
            'This Watch Party room has expired after 24 hours of inactivity.'
        };
      }
      if (room.status === 'ENDED' || room.status === 'CANCELLED') {
        return { status: 'ended', error: 'This Watch Party has already ended.' };
      }

      let verifiedProfileId = input.profileId;
      let verifiedProfileName: string | undefined;
      let verifiedProfileAvatar: string | undefined;
      let verifiedMaxAgeBand = input.maxAgeBand;
      let verifiedRegion = input.ratingRegion;

      if (verifiedMember) {
        const profileCheck = await this.repository.verifyAuthenticatedProfile(
          verifiedMember.userId,
          input.profileId
        );
        if (!profileCheck.ok) {
          return {
            status: 'forbidden_profile',
            error: profileCheck.error || 'Selected profile does not belong to your authenticated account.'
          };
        }
        verifiedProfileId = profileCheck.profileId || verifiedMember.userId;
        verifiedProfileName = profileCheck.resolvedName;
        verifiedProfileAvatar = profileCheck.resolvedAvatar;
        verifiedMaxAgeBand = verifiedMaxAgeBand || profileCheck.maxAgeBand;
        verifiedRegion = verifiedRegion || profileCheck.ratingRegion;
      }

      const isGuest = !verifiedMember;
      const candidateId = verifiedMember
        ? verifiedMember.userId
        : input.participantId && input.participantId.startsWith('guest_')
        ? input.participantId
        : generateParticipantId(true);

      const existingParticipant = room.participants.find(
        (p) => p.id === candidateId || (verifiedMember?.userId && p.supabaseUserId === verifiedMember.userId)
      );

      if (existingParticipant && (existingParticipant.supabaseUserId || existingParticipant.isGuest === false) && !verifiedMember) {
        return {
          status: 'unauthorized',
          error: 'Cannot join with an authenticated ULTRA+ member identity while signed out.'
        };
      }

      if (
        room.bannedIds.includes(candidateId) ||
        (verifiedMember?.userId && room.bannedIds.includes(verifiedMember.userId))
      ) {
        return { status: 'banned', error: 'You have been removed from this Watch Party by the host.' };
      }

    let grantedRole: 'participant' | 'cohost' = 'participant';
    let inviteValidated = false;

    if (!existingParticipant && input.inviteToken && this.repository.isEnabled()) {
      const invRes = await this.repository.validateAndConsumeInvitation(
        room.id,
        input.inviteToken,
        verifiedMember?.userId
      );
      if (!invRes.ok) {
        return {
          status: 'invalid_invite',
          error: invRes.error || 'Invalid or expired Watch Party invitation link.'
        };
      }
      inviteValidated = true;
      if (invRes.data?.role === 'cohost') {
        grantedRole = 'cohost';
      }
    }

    // Check password for new entrants (valid invitation token bypasses room password prompt)
    if (!existingParticipant && room.passwordHash && !inviteValidated) {
      if (!input.password) {
        return { status: 'password_required', error: 'A room password is required to join.' };
      }
      if (!verifyRoomPassword(input.password, room.passwordHash)) {
        return { status: 'invalid_password', error: 'Incorrect room password.' };
      }
    }

    if (!existingParticipant) {
      if (room.status === 'LOCKED' && !inviteValidated) {
        return { status: 'locked', error: 'This room is locked by the host.' };
      }
      if (room.settings.lockWhenStarted && (room.playbackState.playing || room.startedAt)) {
        return { status: 'locked', error: 'This Watch Party has already started and late joins are disabled.' };
      }
      if (room.participants.length >= room.settings.maxParticipants) {
        return {
          status: 'full',
          error: `Room capacity reached (${room.settings.maxParticipants}/${room.settings.maxParticipants} viewers).`
        };
      }
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const displayName = normalizeDisplayName(
      verifiedMember ? verifiedProfileName || input.name : input.name,
      isGuest ? 'Guest Viewer' : 'ULTRA+ Member'
    );
    const profileId = verifiedMember ? verifiedProfileId || candidateId : candidateId;
    const avatar = verifiedMember ? verifiedProfileAvatar || input.avatar : input.avatar;

    if (existingParticipant) {
      this.clearParticipantGraceTimer(room.id, existingParticipant.id);
      if (room.hostId === existingParticipant.id) {
        this.clearHostGraceTimer(room.id);
      }

      existingParticipant.name = displayName;
      existingParticipant.profileId = profileId;
      existingParticipant.avatar = avatar ?? existingParticipant.avatar;
      existingParticipant.lastSeenAt = now;
      existingParticipant.status = 'connected';
      if (verifiedMaxAgeBand) existingParticipant.maxAgeBand = verifiedMaxAgeBand;
      if (verifiedRegion) existingParticipant.ratingRegion = verifiedRegion;

      this.recomputeAgeCeiling(room);
      room.emptySince = null;
      room.updatedAt = nowIso;
      this.touchMeaningfulActivity(room, now);

      const { token, expiresAt } = issueRoomSessionToken({
        participantId: existingParticipant.id,
        profileId: existingParticipant.profileId,
        roomId: room.id,
        roomCode: room.roomCode,
        role: existingParticipant.role,
        isGuest: existingParticipant.isGuest,
        supabaseUserId: verifiedMember?.userId
      });

      await this.repository.upsertMember(room.id, existingParticipant);
      await this.repository.upsertSession({
        roomId: room.id,
        participant: existingParticipant,
        sessionToken: token,
        expiresAt
      });
      await this.repository.updateRoomState(room);
      await this.store.save(room);

      return {
        status: 'joined',
        room: this.toSnapshot(room),
        participant: existingParticipant,
        sessionToken: token,
        tokenExpiresAt: expiresAt
      };
    }

    const participant: WatchPartyParticipantRecord = {
      id: candidateId,
      profileId,
      supabaseUserId: verifiedMember?.userId,
      isGuest,
      name: displayName,
      avatar,
      role: grantedRole,
      isHost: false,
      isCoHost: grantedRole === 'cohost',
      joinedAt: nowIso,
      lastSeenAt: now,
      status: room.settings.permissions.hostApprovalRequired && !inviteValidated ? 'waiting_approval' : 'connected',
      isMuted: true,
      isCameraOn: false,
      isSpeaking: false,
      micAllowedByHost: room.settings.permissions.globalMicAllowed,
      cameraAllowedByHost: room.settings.permissions.globalCameraAllowed,
      maxAgeBand: verifiedMaxAgeBand,
      ratingRegion: verifiedRegion
    };

    if (participant.status === 'waiting_approval') {
      if (!room.waitingRoom.some((p) => p.id === participant.id)) {
        room.waitingRoom.push(participant);
      }
      room.updatedAt = nowIso;
      this.touchMeaningfulActivity(room, now);

      const { token, expiresAt } = issueRoomSessionToken({
        participantId: participant.id,
        profileId: participant.profileId,
        roomId: room.id,
        roomCode: room.roomCode,
        role: participant.role,
        isGuest,
        supabaseUserId: verifiedMember?.userId
      });

      await this.repository.upsertMember(room.id, participant);
      await this.repository.upsertSession({
        roomId: room.id,
        participant,
        sessionToken: token,
        expiresAt
      });
      await this.store.save(room);

      return {
        status: 'waiting_approval',
        room: this.toSnapshot(room),
        participant,
        sessionToken: token,
        tokenExpiresAt: expiresAt
      };
    }

    room.participants.push(participant);
    room.emptySince = null;
    this.recomputeAgeCeiling(room);
    room.activityLog = [
      ...room.activityLog.slice(-49),
      {
        id: generateEntityId('act'),
        text: `${displayName} joined the room`,
        timestamp: nowIso,
        type: 'join'
      }
    ];
    const joinSystemMsg: WatchPartyChatMessage = {
      id: generateUuid(),
      senderId: 'system',
      senderName: 'ULTRA+ Cinema',
      isHost: false,
      message: `${displayName} joined the cinema room.`,
      messageType: 'system',
      createdAt: nowIso
    };
    room.chat = [...room.chat.slice(-99), joinSystemMsg];
    room.updatedAt = nowIso;
    this.touchMeaningfulActivity(room, now);

    const { token, expiresAt } = issueRoomSessionToken({
      participantId: participant.id,
      profileId: participant.profileId,
      roomId: room.id,
      roomCode: room.roomCode,
      role: participant.role,
      isGuest,
      supabaseUserId: verifiedMember?.userId
    });

    await this.repository.upsertMember(room.id, participant);
    await this.repository.upsertSession({
      roomId: room.id,
      participant,
      sessionToken: token,
      expiresAt
    });
    await this.repository.appendMessage(room.id, joinSystemMsg);
    await this.repository.updateRoomState(room);
    await this.store.save(room);

    if (room.privacy === 'public') {
      this.listeners.onPublicDirectoryChanged?.();
    }

    return {
      status: 'joined',
      room: this.toSnapshot(room),
      participant,
      sessionToken: token,
      tokenExpiresAt: expiresAt
    };
    });
  }

  async attachSocket(roomId: string, participantId: string, socketId: string): Promise<WatchPartyRoomSnapshot | null> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room || room.status === 'ENDED' || room.status === 'EXPIRED' || room.status === 'CANCELLED') {
      return null;
    }

    const now = Date.now();
    this.clearParticipantGraceTimer(room.id, participantId);
    const participant = room.participants.find((p) => p.id === participantId);
    if (participant) {
      participant.socketId = socketId;
      participant.status = 'connected';
      participant.lastSeenAt = now;
      if (room.hostId === participantId) {
        this.clearHostGraceTimer(room.id);
      }
      room.emptySince = null;
      this.touchPresence(room, now);
      await this.store.save(room);
      await this.repository.upsertMember(room.id, participant);
      await this.repository.updateSessionSocket(room.id, participantId, socketId, 'active');
    }

    const waiting = room.waitingRoom.find((p) => p.id === participantId);
    if (waiting) {
      waiting.socketId = socketId;
      waiting.lastSeenAt = now;
      this.touchPresence(room, now);
      await this.store.save(room);
      await this.repository.updateSessionSocket(room.id, participantId, socketId, 'active');
    }

    return this.toSnapshot(room);
  }

  async handleSocketDisconnect(roomId: string, participantId: string, socketId: string): Promise<{
    room?: WatchPartyRoomSnapshot;
    graceStarted?: boolean;
  }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room || room.status === 'ENDED' || room.status === 'EXPIRED') return {};

    const participant = room.participants.find((p) => p.id === participantId);
    if (!participant || (participant.socketId && participant.socketId !== socketId)) {
      return {};
    }

    const now = Date.now();
    participant.socketId = null;
    participant.status = 'reconnecting';
    participant.isSpeaking = false;
    participant.lastSeenAt = now;
    this.touchPresence(room, now);
    await this.store.save(room);
    await this.repository.upsertMember(room.id, participant);
    await this.repository.updateSessionSocket(room.id, participantId, null, 'active');

    const env = getEnvironment();
    if (room.hostId === participantId) {
      this.clearHostGraceTimer(room.id);
      const timer = setTimeout(() => {
        this.finalizeHostDisconnect(room.id, participantId).catch(() => {});
      }, env.hostReconnectGraceMs);
      this.hostGraceTimers.set(room.id, timer);
    } else {
      const pKey = `${room.id}:${participantId}`;
      this.clearParticipantGraceTimer(room.id, participantId);
      const timer = setTimeout(() => {
        this.finalizeParticipantDisconnect(room.id, participantId).catch(() => {});
      }, env.participantReconnectGraceMs);
      this.participantGraceTimers.set(pKey, timer);
    }

    return {
      room: this.toSnapshot(room),
      graceStarted: true
    };
  }

  async leaveRoomExplicitly(roomId: string, participantId: string): Promise<{
    room?: WatchPartyRoomSnapshot;
    ended?: boolean;
    hostChanged?: { newHostId: string; newHostName: string; previousHostId: string };
  }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room || room.status === 'ENDED' || room.status === 'EXPIRED') return {};

    this.clearParticipantGraceTimer(room.id, participantId);
    const departing = room.participants.find((p) => p.id === participantId);
    room.participants = room.participants.filter((p) => p.id !== participantId);
    room.waitingRoom = room.waitingRoom.filter((p) => p.id !== participantId);

    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    if (departing) {
      room.activityLog = [
        ...room.activityLog.slice(-49),
        {
          id: generateEntityId('act'),
          text: `${departing.name} left the room`,
          timestamp: nowIso,
          type: 'leave'
        }
      ];
    }

    await this.repository.markMemberLeft(room.id, participantId, 'left');
    await this.repository.updateSessionSocket(room.id, participantId, null, 'ended');

    if (room.participants.length === 0) {
      this.clearHostGraceTimer(room.id);
      room.emptySince = now;
      room.playbackState.playing = false;
      room.updatedAt = nowIso;
      this.touchPresence(room, now);
      await this.store.save(room);
      await this.repository.updateRoomState(room);
      if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();
      return { room: this.toSnapshot(room), ended: false };
    }

    let hostChanged: { newHostId: string; newHostName: string; previousHostId: string } | undefined;
    if (room.hostId === participantId) {
      this.clearHostGraceTimer(room.id);
      const promoted = await this.promoteNextHost(room, participantId, 'host_left');
      if (promoted) {
        hostChanged = {
          newHostId: promoted.id,
          newHostName: promoted.name,
          previousHostId: participantId
        };
      }
    }

    this.recomputeAgeCeiling(room);
    room.updatedAt = nowIso;
    this.touchPresence(room, now);
    await this.store.save(room);
    await this.repository.updateRoomState(room);
    if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();

    return {
      room: this.toSnapshot(room),
      ended: false,
      hostChanged
    };
  }

  private async finalizeHostDisconnect(roomId: string, hostId: string): Promise<void> {
    this.hostGraceTimers.delete(roomId);
    const room = await this.getRoomOrLoad(roomId);
    if (!room || room.status === 'ENDED' || room.status === 'EXPIRED') return;
    const host = room.participants.find((p) => p.id === hostId);
    if (host && host.status === 'connected' && host.socketId) return;

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    room.participants = room.participants.filter((p) => p.id !== hostId);

    await this.repository.markMemberLeft(room.id, hostId, 'disconnected');
    await this.repository.updateSessionSocket(room.id, hostId, null, 'ended');

    if (room.participants.length === 0) {
      room.emptySince = now;
      room.playbackState.playing = false;
      room.updatedAt = nowIso;
      this.touchPresence(room, now);
      await this.store.save(room);
      await this.repository.updateRoomState(room);
      if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();
      return;
    }

    const promoted = await this.promoteNextHost(room, hostId, 'host_disconnected_grace_expired');
    this.recomputeAgeCeiling(room);
    room.updatedAt = nowIso;
    this.touchPresence(room, now);
    await this.store.save(room);
    await this.repository.updateRoomState(room);

    if (promoted) {
      const snapshot = this.toSnapshot(room);
      this.listeners.onHostChanged?.({
        roomId: room.id,
        newHostId: promoted.id,
        newHostName: promoted.name,
        previousHostId: hostId,
        reason: 'host_disconnected_grace_expired',
        snapshot
      });
    }
    if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();
  }

  private async finalizeParticipantDisconnect(roomId: string, participantId: string): Promise<void> {
    this.participantGraceTimers.delete(`${roomId}:${participantId}`);
    const room = await this.getRoomOrLoad(roomId);
    if (!room || room.status === 'ENDED' || room.status === 'EXPIRED') return;
    const p = room.participants.find((item) => item.id === participantId);
    if (!p || (p.status === 'connected' && p.socketId)) return;

    room.participants = room.participants.filter((item) => item.id !== participantId);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    if (room.participants.length === 0) {
      room.emptySince = now;
      room.playbackState.playing = false;
    }
    this.recomputeAgeCeiling(room);
    room.activityLog = [
      ...room.activityLog.slice(-49),
      {
        id: generateEntityId('act'),
        text: `${p.name} timed out after disconnecting`,
        timestamp: nowIso,
        type: 'leave'
      }
    ];
    room.updatedAt = nowIso;
    this.touchPresence(room, now);
    await this.store.save(room);
    await this.repository.markMemberLeft(room.id, participantId, 'timed_out');
    await this.repository.updateSessionSocket(room.id, participantId, null, 'ended');
    await this.repository.updateRoomState(room);
    if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();
  }

  private async promoteNextHost(
    room: WatchPartyRoomInternal,
    previousHostId: string,
    reason: 'transferred' | 'host_disconnected_grace_expired' | 'host_left'
  ): Promise<WatchPartyParticipantRecord | null> {
    const candidates = room.participants.filter((p) => p.id !== previousHostId);
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const aConn = a.status === 'connected' ? 0 : 1;
      const bConn = b.status === 'connected' ? 0 : 1;
      if (aConn !== bConn) return aConn - bConn;

      const aCo = a.isCoHost ? 0 : 1;
      const bCo = b.isCoHost ? 0 : 1;
      if (aCo !== bCo) return aCo - bCo;

      return Date.parse(a.joinedAt) - Date.parse(b.joinedAt);
    });

    const winner = candidates[0];
    room.participants.forEach((p) => {
      if (p.id === winner.id) {
        p.isHost = true;
        p.isCoHost = false;
        p.role = 'host';
        p.micAllowedByHost = true;
        p.cameraAllowedByHost = true;
      } else {
        p.isHost = false;
        if (p.role === 'host') p.role = 'participant';
      }
    });

    room.hostId = winner.id;
    room.hostSupabaseUserId = winner.supabaseUserId;
    room.hostProfileId = winner.profileId;
    room.hostName = winner.name;
    room.hostAvatar = winner.avatar;
    room.hostIsGuest = winner.isGuest;

    const nowIso = new Date().toISOString();
    const messageText =
      reason === 'transferred'
        ? `Host role transferred to ${winner.name}.`
        : `${winner.name} is now the Watch Party host.`;

    const sysMsg: WatchPartyChatMessage = {
      id: generateUuid(),
      senderId: 'system',
      senderName: 'ULTRA+ Cinema',
      isHost: false,
      message: messageText,
      messageType: 'system',
      createdAt: nowIso
    };
    room.chat = [...room.chat.slice(-99), sysMsg];
    room.activityLog = [
      ...room.activityLog.slice(-49),
      {
        id: generateEntityId('act'),
        text: messageText,
        timestamp: nowIso,
        type: 'status'
      }
    ];

    await this.repository.upsertMember(room.id, winner);
    await this.repository.appendMessage(room.id, sysMsg);
    return winner;
  }

  async processPlaybackCommand(
    roomId: string,
    actorId: string,
    input: PlaybackCommandInput
  ): Promise<
    | { ok: true; deduplicated?: boolean; event: PlaybackSyncEventPayload; snapshot: WatchPartyRoomSnapshot }
    | { ok: false; error: string }
  > {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.status === 'ENDED' || room.status === 'EXPIRED' || room.status === 'CANCELLED') {
      return { ok: false, error: room.expirationReason || 'Watch Party has ended.' };
    }

    const actor = room.participants.find((p) => p.id === actorId);
    if (!actor) return { ok: false, error: 'Only joined room participants can access playback.' };

    const isAuthorizedController =
      actor.isHost || actor.isCoHost || room.settings.permissions.followersCanControlPlayback;

    if (!isAuthorizedController) {
      return { ok: false, error: 'Only the host can control synchronized playback for this room.' };
    }

    const incomingCommandId = sanitizeText(input.commandId, 64);
    if (incomingCommandId) {
      const seen = this.recentCommandIds.get(room.id) || [];
      if (seen.includes(incomingCommandId) || room.playbackState.commandId === incomingCommandId) {
        return {
          ok: true,
          deduplicated: true,
          event: {
            roomId: room.id,
            action: input.action,
            time: room.playbackState.currentTime,
            duration: room.playbackState.duration,
            playbackRate: room.playbackState.playbackRate,
            seasonNumber: room.playbackState.seasonNumber,
            episodeNumber: room.playbackState.episodeNumber,
            bufferStatus: input.bufferStatus || (room.playbackState.playing ? 'playing' : 'ready'),
            commandId: incomingCommandId,
            revision: room.playbackState.revision,
            senderId: actor.id,
            senderName: actor.name,
            sentAt: room.playbackState.serverUpdatedAt,
            serverReceiptTime: Date.now(),
            playbackState: { ...room.playbackState }
          },
          snapshot: this.toSnapshot(room)
        };
      }
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const cleanTime = clampPlaybackTime(input.time);
    const cleanDuration = clampPlaybackDuration(input.duration);
    const cleanRate = input.playbackRate !== undefined ? clampPlaybackRate(input.playbackRate) : room.playbackState.playbackRate;

    if (input.action === 'play') {
      room.playbackState.playing = true;
      room.status = room.status === 'LOCKED' ? 'LOCKED' : 'LIVE';
      if (!room.startedAt) room.startedAt = nowIso;
    } else if (input.action === 'pause') {
      room.playbackState.playing = false;
    } else if (input.action === 'episode_change') {
      if (room.content.type === 'tv') {
        const nextSeason = Number.isInteger(Number(input.seasonNumber)) && Number(input.seasonNumber) >= 0
          ? Number(input.seasonNumber)
          : room.playbackState.seasonNumber || 1;
        const nextEpisode = Number.isInteger(Number(input.episodeNumber)) && Number(input.episodeNumber) > 0
          ? Number(input.episodeNumber)
          : room.playbackState.episodeNumber || 1;
        const episodeChanged =
          room.playbackState.seasonNumber !== nextSeason ||
          room.playbackState.episodeNumber !== nextEpisode;
        room.playbackState.seasonNumber = nextSeason;
        room.playbackState.episodeNumber = nextEpisode;
        room.playbackState.currentTime = cleanTime;
        if (episodeChanged && cleanDuration === undefined) {
          room.playbackState.duration = 0;
        }
      }
    }

    if (input.action !== 'buffer') {
      room.playbackState.currentTime = cleanTime;
      room.playbackState.playbackRate = cleanRate;
      if (cleanDuration !== undefined) {
        room.playbackState.duration = cleanDuration;
      }
      if (input.seasonNumber !== undefined && room.content.type === 'tv') {
        room.playbackState.seasonNumber = Math.max(0, Math.floor(Number(input.seasonNumber)));
      }
      if (input.episodeNumber !== undefined && room.content.type === 'tv') {
        room.playbackState.episodeNumber = Math.max(1, Math.floor(Number(input.episodeNumber)));
      }
    }

    const commandId = incomingCommandId || generateEntityId('cmd');
    room.playbackState.revision += 1;
    room.playbackState.updatedAt = now;
    room.playbackState.serverUpdatedAt = now;
    room.playbackState.updatedBy = actor.name;
    room.playbackState.updatedById = actor.id;
    room.playbackState.commandId = commandId;
    actor.currentPlaybackTime = cleanTime;
    actor.lastSeenAt = now;
    room.updatedAt = nowIso;
    if (input.action === 'heartbeat' || input.action === 'buffer') {
      // Background heartbeats & buffer checks keep presence fresh without extending the 24h inactivity expiration timer
      this.touchPresence(room, now);
    } else {
      this.touchMeaningfulActivity(room, now);
    }

    // Track bounded command history per room to prevent duplicate echo rebroadcasts
    const updatedSeen = [...(this.recentCommandIds.get(room.id) || []), commandId].slice(-100);
    this.recentCommandIds.set(room.id, updatedSeen);

    await this.store.save(room);

    // Persist playback transitions immediately; throttle 5s heartbeats to avoid redundant SQL writes
    const lastPersist = this.lastPlaybackPersistAt.get(room.id) || 0;
    if (input.action !== 'heartbeat' || now - lastPersist >= 15_000) {
      this.lastPlaybackPersistAt.set(room.id, now);
      await this.repository.updateRoomState(room);
    }

    const payload: PlaybackSyncEventPayload = {
      roomId: room.id,
      action: input.action,
      time: room.playbackState.currentTime,
      duration: room.playbackState.duration,
      playbackRate: room.playbackState.playbackRate,
      seasonNumber: room.playbackState.seasonNumber,
      episodeNumber: room.playbackState.episodeNumber,
      bufferStatus: input.bufferStatus || (room.playbackState.playing ? 'playing' : 'ready'),
      commandId: room.playbackState.commandId,
      revision: room.playbackState.revision,
      senderId: actor.id,
      senderName: actor.name,
      sentAt: now,
      serverReceiptTime: now,
      playbackState: { ...room.playbackState }
    };

    return { ok: true, event: payload, snapshot: this.toSnapshot(room) };
  }

  private isSafeMediaUrl(candidate: unknown): candidate is string {
    if (typeof candidate !== 'string') return false;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 1000) return false;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:') return true;
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async appendChatMessage(
    roomId: string,
    senderId: string,
    text: string,
    isSpoiler = false,
    options?: {
      replyTo?: Partial<WatchPartyChatReplyRef>;
      customEmojis?: Array<Partial<WatchPartyCustomEmojiToken>>;
    }
  ): Promise<{ ok: true; message: WatchPartyChatMessage } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.status === 'ENDED' || room.status === 'EXPIRED' || room.status === 'CANCELLED') {
      return { ok: false, error: room.expirationReason || 'Watch Party has ended.' };
    }
    if (!room.settings.chatAvailable) return { ok: false, error: 'Chat is disabled by the host.' };

    const sender = room.participants.find((p) => p.id === senderId);
    if (!sender) return { ok: false, error: 'You are not a participant in this room.' };

    const cleanMessage = sanitizeText(text, 500);
    if (!cleanMessage) return { ok: false, error: 'Message cannot be empty.' };

    let replyTo: WatchPartyChatReplyRef | undefined;
    if (options?.replyTo?.messageId) {
      const replyMsgId = sanitizeText(String(options.replyTo.messageId), 80);
      const replySender = sanitizeText(String(options.replyTo.senderName || 'Viewer'), 60);
      const replyPreview = sanitizeText(String(options.replyTo.preview || ''), 120);
      if (replyMsgId && replyPreview) {
        replyTo = {
          messageId: replyMsgId,
          senderName: replySender || 'Viewer',
          preview: replyPreview
        };
      }
    }

    let customEmojis: WatchPartyCustomEmojiToken[] | undefined;
    if (Array.isArray(options?.customEmojis) && options.customEmojis.length > 0) {
      const sanitizedTokens: WatchPartyCustomEmojiToken[] = [];
      for (const token of options.customEmojis.slice(0, 8)) {
        const shortcode = sanitizeText(String(token?.shortcode || ''), 32).replace(/[^a-zA-Z0-9_-]/g, '');
        if (!shortcode || !this.isSafeMediaUrl(token?.imageUrl)) continue;
        sanitizedTokens.push({
          shortcode,
          imageUrl: token.imageUrl.trim(),
          name: token.name ? sanitizeText(String(token.name), 48) : undefined,
          animated: Boolean(token.animated)
        });
      }
      if (sanitizedTokens.length > 0) {
        customEmojis = sanitizedTokens;
      }
    }

    const now = Date.now();
    const msg: WatchPartyChatMessage = {
      id: generateUuid(),
      senderId: sender.id,
      senderSupabaseUserId: sender.supabaseUserId,
      senderProfileId: sender.profileId,
      senderName: sender.name,
      senderAvatar: sender.avatar,
      isHost: sender.isHost,
      isCoHost: sender.isCoHost,
      isGuest: sender.isGuest,
      message: cleanMessage,
      messageType: 'chat',
      isSpoiler: Boolean(isSpoiler),
      replyTo,
      customEmojis,
      createdAt: new Date(now).toISOString()
    };

    // Persist to PostgreSQL BEFORE claiming delivery (never emit/ack ok on persistence failure)
    const dbRes = await this.repository.appendMessage(room.id, msg);
    if (!dbRes.ok) {
      return { ok: false, error: dbRes.error || 'Failed to save message to Watch Party history.' };
    }

    const persistedMsg: WatchPartyChatMessage = {
      ...(dbRes.data || msg),
      ...(replyTo ? { replyTo } : {}),
      ...(customEmojis ? { customEmojis } : {})
    };
    const deduped = room.chat.filter((m) => m.id !== persistedMsg.id);
    room.chat = [...deduped, persistedMsg].slice(-100);
    room.updatedAt = persistedMsg.createdAt;
    this.touchMeaningfulActivity(room, now);
    await this.store.save(room);

    const { senderSupabaseUserId: _suid, senderProfileId: _spid, ...publicMsg } = persistedMsg;
    return { ok: true, message: publicMsg };
  }

  async getPersistedMessages(roomId: string): Promise<{ ok: true; messages: WatchPartyChatMessage[] } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };

    if (this.repository.isEnabled()) {
      const dbRes = await this.repository.fetchMessages(room.id, 100);
      if (dbRes.ok && dbRes.data) {
        room.chat = dbRes.data;
        await this.store.save(room);
      }
    }

    return {
      ok: true,
      messages: room.chat.map(({ senderSupabaseUserId: _suid, senderProfileId: _spid, ...msg }) => msg)
    };
  }

  async createReaction(
    roomId: string,
    participantId: string,
    emoji: string,
    customEmojiUrl?: string
  ): Promise<{ ok: true; reaction: QuickReactionBroadcast } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    const sender = room.participants.find((p) => p.id === participantId);
    if (!sender) return { ok: false, error: 'Not in room.' };

    const cleanEmoji = sanitizeText(emoji, 36);
    if (!cleanEmoji) return { ok: false, error: 'Reaction emoji required.' };

    const safeCustomUrl = customEmojiUrl && this.isSafeMediaUrl(customEmojiUrl)
      ? customEmojiUrl.trim()
      : undefined;

    room.lastActivityAt = Date.now();
    room.lastActiveAt = room.lastActivityAt;
    return {
      ok: true,
      reaction: {
        id: generateEntityId('react'),
        roomId: room.id,
        emoji: cleanEmoji,
        customEmojiUrl: safeCustomUrl,
        participantId: sender.id,
        participantName: sender.name,
        timestamp: Date.now()
      }
    };
  }

  async createSoundboardPlay(
    roomId: string,
    participantId: string,
    payload: {
      soundId?: string;
      soundboardId?: string;
      soundName?: string;
      audioUrl?: string;
      durationMs?: number;
    }
  ): Promise<{ ok: true; event: SoundboardPlayBroadcast } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.status === 'ENDED' || room.status === 'EXPIRED' || room.status === 'CANCELLED') {
      return { ok: false, error: room.expirationReason || 'Watch Party has ended.' };
    }

    const sender = room.participants.find((p) => p.id === participantId);
    if (!sender) return { ok: false, error: 'You are not a participant in this room.' };

    const enabled = room.settings.soundboardsEnabled !== false;
    const permission: WatchPartySoundboardPermission =
      room.settings.soundboardPermission || room.settings.permissions.soundboardPermission || 'everyone';

    if (!enabled || permission === 'disabled') {
      return { ok: false, error: 'Soundboards are disabled in this room.' };
    }
    if (permission === 'hosts_only' && !sender.isHost && !sender.isCoHost) {
      return { ok: false, error: 'Only hosts and co-hosts can play soundboard clips in this room.' };
    }

    if (!this.isSafeMediaUrl(payload?.audioUrl)) {
      return { ok: false, error: 'Invalid soundboard audio URL.' };
    }

    const soundId = sanitizeText(String(payload?.soundId || ''), 80);
    const soundboardId = sanitizeText(String(payload?.soundboardId || ''), 80);
    const soundName = sanitizeText(String(payload?.soundName || ''), 64);
    if (!soundId || !soundName) {
      return { ok: false, error: 'Sound identifier and name are required.' };
    }

    const cooldownSeconds = Math.max(1, Math.min(30, Number(room.settings.soundboardCooldownSeconds || 3)));
    const cooldownKey = `${room.id}:${sender.id}`;
    const now = Date.now();
    const lastPlayed = this.soundboardCooldowns.get(cooldownKey) || 0;
    if (!sender.isHost && now - lastPlayed < cooldownSeconds * 1000) {
      const waitSec = Math.ceil((cooldownSeconds * 1000 - (now - lastPlayed)) / 1000);
      return { ok: false, error: `Soundboard cooldown active (${waitSec}s remaining).` };
    }
    this.soundboardCooldowns.set(cooldownKey, now);

    // Opportunistic cleanup to keep map bounded across long server lifetimes
    if (this.soundboardCooldowns.size > 2000) {
      const cutoff = now - 60_000;
      for (const [k, v] of this.soundboardCooldowns.entries()) {
        if (v < cutoff) this.soundboardCooldowns.delete(k);
      }
    }

    const rawDuration = Number(payload?.durationMs);
    const durationMs =
      Number.isFinite(rawDuration) && rawDuration > 0
        ? Math.min(15_000, Math.round(rawDuration))
        : undefined;

    this.touchMeaningfulActivity(room, now);
    return {
      ok: true,
      event: {
        id: generateEntityId('sb'),
        roomId: room.id,
        soundId,
        soundboardId: soundboardId || 'community',
        soundName,
        audioUrl: payload.audioUrl.trim(),
        durationMs,
        participantId: sender.id,
        participantName: sender.name,
        timestamp: now
      }
    };
  }

  async updateMediaState(
    roomId: string,
    participantId: string,
    state: { isMuted: boolean; isCameraOn: boolean; isScreenSharing?: boolean; isSpeaking?: boolean }
  ): Promise<{
    ok: true;
    payload: {
      roomId: string;
      participantId: string;
      isMuted: boolean;
      isCameraOn: boolean;
      isScreenSharing: boolean;
      isSpeaking: boolean;
      micAllowedByHost: boolean;
      cameraAllowedByHost: boolean;
    };
  } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    const participant = room.participants.find((p) => p.id === participantId);
    if (!participant) return { ok: false, error: 'Not in room.' };

    const effectiveMicAllowed = participant.isHost ? true : participant.micAllowedByHost && room.settings.permissions.globalMicAllowed;
    const effectiveCamAllowed = participant.isHost ? true : participant.cameraAllowedByHost && room.settings.permissions.globalCameraAllowed;

    participant.isMuted = effectiveMicAllowed ? Boolean(state.isMuted) : true;
    participant.isCameraOn = effectiveCamAllowed ? Boolean(state.isCameraOn) : false;
    participant.isScreenSharing = effectiveCamAllowed ? Boolean(state.isScreenSharing) : false;
    participant.isSpeaking = participant.isMuted ? false : Boolean(state.isSpeaking);
    participant.lastSeenAt = Date.now();

    await this.store.save(room);
    await this.repository.upsertMember(room.id, participant);

    return {
      ok: true,
      payload: {
        roomId: room.id,
        participantId: participant.id,
        isMuted: participant.isMuted,
        isCameraOn: participant.isCameraOn,
        isScreenSharing: Boolean(participant.isScreenSharing),
        isSpeaking: participant.isSpeaking,
        micAllowedByHost: effectiveMicAllowed,
        cameraAllowedByHost: effectiveCamAllowed
      }
    };
  }

  async updateRoomSettings(
    roomId: string,
    actorId: string,
    updates: {
      partyName?: string;
      privacy?: 'public' | 'private';
      selectedServer?: string;
      globalMicAllowed?: boolean;
      globalCameraAllowed?: boolean;
      hostApprovalRequired?: boolean;
      followersCanControlPlayback?: boolean;
      chatAvailable?: boolean;
      lockWhenStarted?: boolean;
      autoFullscreenOnJoin?: boolean;
      locked?: boolean;
      soundboardsEnabled?: boolean;
      soundboardPermission?: WatchPartySoundboardPermission;
      soundboardCooldownSeconds?: number;
      roomTheme?: WatchPartyRoomTheme;
    }
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the host can change room settings.' };

    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    if (typeof updates.partyName === 'string' && updates.partyName.trim()) {
      room.partyName = sanitizeText(updates.partyName, 80);
    }
    if (updates.privacy === 'public' || updates.privacy === 'private') {
      room.privacy = updates.privacy;
      room.settings.publicDiscovery = updates.privacy === 'public';
    }
    if (updates.selectedServer && isSupportedWatchPartyProvider(updates.selectedServer)) {
      room.selectedServer = updates.selectedServer;
      room.settings.defaultServer = updates.selectedServer;
      room.playbackState.providerId = updates.selectedServer;
      room.playbackState.selectedServer = updates.selectedServer;
    }
    if (typeof updates.globalMicAllowed === 'boolean') {
      room.settings.permissions.globalMicAllowed = updates.globalMicAllowed;
      room.participants.forEach((p) => {
        if (!p.isHost) {
          p.micAllowedByHost = updates.globalMicAllowed!;
          if (!updates.globalMicAllowed) {
            p.isMuted = true;
            p.isSpeaking = false;
          }
        }
      });
    }
    if (typeof updates.globalCameraAllowed === 'boolean') {
      room.settings.permissions.globalCameraAllowed = updates.globalCameraAllowed;
      room.participants.forEach((p) => {
        if (!p.isHost) {
          p.cameraAllowedByHost = updates.globalCameraAllowed!;
          if (!updates.globalCameraAllowed) {
            p.isCameraOn = false;
          }
        }
      });
    }
    if (typeof updates.hostApprovalRequired === 'boolean') {
      room.settings.permissions.hostApprovalRequired = updates.hostApprovalRequired;
    }
    if (typeof updates.followersCanControlPlayback === 'boolean') {
      room.settings.permissions.followersCanControlPlayback = updates.followersCanControlPlayback;
    }
    if (typeof updates.chatAvailable === 'boolean') {
      room.settings.chatAvailable = updates.chatAvailable;
    }
    if (typeof updates.lockWhenStarted === 'boolean') {
      room.settings.lockWhenStarted = updates.lockWhenStarted;
      room.settings.allowLateJoin = !updates.lockWhenStarted;
    }
    if (typeof updates.autoFullscreenOnJoin === 'boolean') {
      room.settings.autoFullscreenOnJoin = updates.autoFullscreenOnJoin;
    }
    if (typeof updates.soundboardsEnabled === 'boolean') {
      room.settings.soundboardsEnabled = updates.soundboardsEnabled;
    }
    if (
      updates.soundboardPermission === 'everyone' ||
      updates.soundboardPermission === 'hosts_only' ||
      updates.soundboardPermission === 'disabled'
    ) {
      room.settings.soundboardPermission = updates.soundboardPermission;
      room.settings.permissions.soundboardPermission = updates.soundboardPermission;
    }
    if (updates.soundboardCooldownSeconds !== undefined) {
      const parsed = Number(updates.soundboardCooldownSeconds);
      if (Number.isFinite(parsed)) {
        room.settings.soundboardCooldownSeconds = Math.max(1, Math.min(30, Math.round(parsed)));
      }
    }
    const allowedThemes: WatchPartyRoomTheme[] = [
      'midnight',
      'cinema',
      'aurora',
      'minimal',
      'cosmic',
      'velvet'
    ];
    if (updates.roomTheme && allowedThemes.includes(updates.roomTheme)) {
      room.settings.roomTheme = updates.roomTheme;
    }
    if (typeof updates.locked === 'boolean' && room.status !== 'ENDED' && room.status !== 'EXPIRED') {
      room.status = updates.locked ? 'LOCKED' : room.playbackState.playing ? 'LIVE' : 'OPEN';
      room.lockedAt = updates.locked ? nowIso : null;
    }

    room.updatedAt = nowIso;
    this.touchMeaningfulActivity(room, now);
    await this.store.save(room);
    await this.repository.updateRoomState(room);
    this.listeners.onPublicDirectoryChanged?.();

    return { ok: true, snapshot: this.toSnapshot(room) };
  }

  async admitWaitingParticipant(
    roomId: string,
    actorId: string,
    targetId: string
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot; targetSocketId?: string | null } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Host authorization required.' };

    const idx = room.waitingRoom.findIndex((p) => p.id === targetId);
    if (idx < 0) return { ok: false, error: 'Participant is no longer in waiting room.' };

    if (room.participants.length >= room.settings.maxParticipants) {
      return { ok: false, error: 'Room is at full capacity.' };
    }

    const [admitted] = room.waitingRoom.splice(idx, 1);
    admitted.status = 'connected';
    admitted.micAllowedByHost = room.settings.permissions.globalMicAllowed;
    admitted.cameraAllowedByHost = room.settings.permissions.globalCameraAllowed;
    room.participants.push(admitted);
    this.recomputeAgeCeiling(room);
    room.updatedAt = new Date().toISOString();
    room.lastActivityAt = Date.now();
    await this.store.save(room);
    await this.repository.upsertMember(room.id, admitted);
    await this.repository.updateRoomState(room);

    return {
      ok: true,
      snapshot: this.toSnapshot(room),
      targetSocketId: admitted.socketId
    };
  }

  async rejectWaitingParticipant(
    roomId: string,
    actorId: string,
    targetId: string
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot; targetSocketId?: string | null } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Host authorization required.' };

    const target = room.waitingRoom.find((p) => p.id === targetId);
    room.waitingRoom = room.waitingRoom.filter((p) => p.id !== targetId);
    room.updatedAt = new Date().toISOString();
    await this.store.save(room);
    await this.repository.markMemberLeft(room.id, targetId, 'rejected');
    await this.repository.updateSessionSocket(room.id, targetId, null, 'ended');

    return {
      ok: true,
      snapshot: this.toSnapshot(room),
      targetSocketId: target?.socketId
    };
  }

  async kickParticipant(
    roomId: string,
    actorId: string,
    targetId: string,
    reason?: string
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot; targetSocketId?: string | null } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the host can remove participants.' };
    if (targetId === actorId) return { ok: false, error: 'Host cannot kick themselves.' };

    const target = room.participants.find((p) => p.id === targetId);
    if (!target) return { ok: false, error: 'Participant not found in room.' };

    const actor = room.participants.find((p) => p.id === actorId);

    this.clearParticipantGraceTimer(room.id, targetId);
    room.participants = room.participants.filter((p) => p.id !== targetId);
    if (!room.bannedIds.includes(targetId)) {
      room.bannedIds.push(targetId);
    }
    if (target.supabaseUserId && !room.bannedIds.includes(target.supabaseUserId)) {
      room.bannedIds.push(target.supabaseUserId);
    }

    const nowIso = new Date().toISOString();
    room.activityLog = [
      ...room.activityLog.slice(-49),
      {
        id: generateEntityId('act'),
        text: `Host removed ${target.name} from the room`,
        timestamp: nowIso,
        type: 'permission'
      }
    ];
    this.recomputeAgeCeiling(room);
    room.updatedAt = nowIso;
    room.lastActivityAt = Date.now();
    await this.store.save(room);

    await this.repository.createBan({
      roomId: room.id,
      targetParticipantId: target.id,
      targetSupabaseUserId: target.supabaseUserId,
      targetProfileId: target.profileId,
      targetName: target.name,
      bannedByParticipantId: actorId,
      bannedBySupabaseUserId: actor?.supabaseUserId,
      reason: sanitizeText(reason, 200) || 'Removed by host'
    });
    await this.repository.markMemberLeft(room.id, targetId, 'kicked');
    await this.repository.updateSessionSocket(room.id, targetId, null, 'ended');
    await this.repository.updateRoomState(room);

    return {
      ok: true,
      snapshot: this.toSnapshot(room),
      targetSocketId: target.socketId
    };
  }

  async muteParticipantByHost(
    roomId: string,
    actorId: string,
    targetId: string,
    micAllowed: boolean,
    cameraAllowed?: boolean
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot; targetSocketId?: string | null } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the host can update participant permissions.' };

    const target = room.participants.find((p) => p.id === targetId);
    if (!target) return { ok: false, error: 'Participant not found.' };

    target.micAllowedByHost = micAllowed;
    if (!micAllowed) {
      target.isMuted = true;
      target.isSpeaking = false;
    }
    if (typeof cameraAllowed === 'boolean') {
      target.cameraAllowedByHost = cameraAllowed;
      if (!cameraAllowed) {
        target.isCameraOn = false;
      }
    }

    room.updatedAt = new Date().toISOString();
    await this.store.save(room);
    await this.repository.upsertMember(room.id, target);

    return {
      ok: true,
      snapshot: this.toSnapshot(room),
      targetSocketId: target.socketId
    };
  }

  async transferHost(
    roomId: string,
    actorId: string,
    targetId: string
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot; newHostName: string } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the current host can transfer host control.' };

    const target = room.participants.find((p) => p.id === targetId);
    if (!target) return { ok: false, error: 'Target participant is not in the room.' };

    const previousHost = room.participants.find((p) => p.id === actorId);

    room.participants.forEach((p) => {
      if (p.id === targetId) {
        p.isHost = true;
        p.isCoHost = false;
        p.role = 'host';
        p.micAllowedByHost = true;
        p.cameraAllowedByHost = true;
      } else {
        p.isHost = false;
        if (p.role === 'host') p.role = 'participant';
      }
    });

    room.hostId = target.id;
    room.hostSupabaseUserId = target.supabaseUserId;
    room.hostProfileId = target.profileId;
    room.hostName = target.name;
    room.hostAvatar = target.avatar;
    room.hostIsGuest = target.isGuest;

    const nowIso = new Date().toISOString();
    const sysMsg: WatchPartyChatMessage = {
      id: generateUuid(),
      senderId: 'system',
      senderName: 'ULTRA+ Cinema',
      isHost: false,
      message: `${target.name} is now the Watch Party host.`,
      messageType: 'system',
      createdAt: nowIso
    };
    room.chat = [...room.chat.slice(-99), sysMsg];
    room.updatedAt = nowIso;
    await this.store.save(room);

    if (previousHost) await this.repository.upsertMember(room.id, previousHost);
    await this.repository.upsertMember(room.id, target);
    await this.repository.appendMessage(room.id, sysMsg);
    await this.repository.updateRoomState(room);

    return {
      ok: true,
      snapshot: this.toSnapshot(room),
      newHostName: target.name
    };
  }

  async endRoom(
    roomId: string,
    actorId: string
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the host can end this Watch Party.' };

    this.clearRoomTimers(room.id);
    const nowIso = new Date().toISOString();
    room.status = 'ENDED';
    room.endedAt = nowIso;
    room.expirationReason = 'Ended by host';
    room.playbackState.playing = false;
    room.updatedAt = nowIso;
    await this.store.save(room);
    await this.repository.updateRoomState(room);
    for (const p of room.participants) {
      await this.repository.updateSessionSocket(room.id, p.id, null, 'ended');
    }

    if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();

    return { ok: true, snapshot: this.toSnapshot(room) };
  }

  async queueAction(
    roomId: string,
    actorId: string,
    action: 'add' | 'vote' | 'remove' | 'play_next',
    payload: {
      queueItemId?: string;
      item?: {
        tmdbId: number;
        title: string;
        type: 'movie' | 'tv';
        posterPath?: string | null;
        backdropPath?: string | null;
        year?: number;
        seasonNumber?: number;
        episodeNumber?: number;
      };
    }
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot } | { ok: false; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    const actor = room.participants.find((p) => p.id === actorId);
    if (!actor) return { ok: false, error: 'Not a participant.' };

    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    if (action === 'add') {
      const item = payload.item;
      if (!item || !Number.isInteger(Number(item.tmdbId)) || Number(item.tmdbId) <= 0 || !item.title?.trim()) {
        return { ok: false, error: 'Invalid queue content item.' };
      }
      if (room.settings.queue.length >= 25) {
        return { ok: false, error: 'Shared queue limit reached (25 titles max).' };
      }
      const qItem: WatchPartyQueueItem = {
        id: generateEntityId('q'),
        contentId: String(item.tmdbId),
        tmdbId: Number(item.tmdbId),
        title: sanitizeText(item.title, 160),
        posterPath: item.posterPath || null,
        backdropPath: item.backdropPath || null,
        type: item.type === 'tv' ? 'tv' : 'movie',
        year: item.year,
        seasonNumber: item.type === 'tv' ? item.seasonNumber || 1 : undefined,
        episodeNumber: item.type === 'tv' ? item.episodeNumber || 1 : undefined,
        suggestedBy: actor.name,
        suggestedById: actor.id,
        votes: [actor.id],
        createdAt: nowIso
      };
      room.settings.queue.push(qItem);
    } else if (action === 'vote') {
      room.settings.queue = room.settings.queue.map((q) => {
        if (q.id !== payload.queueItemId) return q;
        const hasVoted = q.votes.includes(actor.id);
        return {
          ...q,
          votes: hasVoted ? q.votes.filter((id) => id !== actor.id) : [...q.votes, actor.id]
        };
      });
    } else if (action === 'remove') {
      const target = room.settings.queue.find((q) => q.id === payload.queueItemId);
      if (!target) return { ok: false, error: 'Queue item not found.' };
      if (!actor.isHost && target.suggestedById !== actor.id) {
        return { ok: false, error: 'Only the host or suggester can remove this title.' };
      }
      room.settings.queue = room.settings.queue.filter((q) => q.id !== payload.queueItemId);
    } else if (action === 'play_next') {
      if (!actor.isHost) return { ok: false, error: 'Only the host can switch the room title.' };
      const target = room.settings.queue.find((q) => q.id === payload.queueItemId);
      if (!target) return { ok: false, error: 'Queue item not found.' };
      room.settings.queue = room.settings.queue.filter((q) => q.id !== payload.queueItemId);
      room.content = {
        id: target.tmdbId,
        tmdbId: target.tmdbId,
        type: target.type,
        title: target.title,
        posterPath: target.posterPath ?? room.content.posterPath,
        backdropPath: target.backdropPath ?? room.content.backdropPath,
        year: target.year
      };
      room.playbackState.playing = false;
      room.playbackState.currentTime = 0;
      room.playbackState.revision += 1;
      room.playbackState.seasonNumber = target.type === 'tv' ? target.seasonNumber || 1 : undefined;
      room.playbackState.episodeNumber = target.type === 'tv' ? target.episodeNumber || 1 : undefined;
      room.playbackState.updatedAt = now;
      room.playbackState.serverUpdatedAt = now;
      room.playbackState.updatedBy = actor.name;
      room.playbackState.updatedById = actor.id;
      room.playbackState.commandId = generateEntityId('cmd');
    }

    room.updatedAt = nowIso;
    this.touchMeaningfulActivity(room, now);
    await this.store.save(room);
    await this.repository.updateRoomState(room);

    return { ok: true, snapshot: this.toSnapshot(room) };
  }

  async createInvitation(
    roomId: string,
    actorId: string,
    options: {
      invitedEmail?: string;
      invitedProfileId?: string;
      role?: 'participant' | 'cohost';
      maxUses?: number;
      expiresInHours?: number;
    }
  ): Promise<
    | { ok: true; invitation: WatchPartyInvitationSummary; inviteToken: string }
    | { ok: false; status: number; error: string }
  > {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, status: 404, error: 'Watch Party room not found.' };

    const actor = room.participants.find((p) => p.id === actorId);
    if (!actor || (!actor.isHost && !actor.isCoHost && room.hostId !== actorId)) {
      return { ok: false, status: 403, error: 'Only the host can create Watch Party invitations.' };
    }

    const created = await this.repository.createInvitation({
      roomId: room.id,
      inviterParticipantId: actor.id,
      inviterSupabaseUserId: actor.supabaseUserId,
      invitedEmail: sanitizeText(options.invitedEmail, 160) || undefined,
      invitedProfileId: sanitizeText(options.invitedProfileId, 80) || undefined,
      role: options.role,
      maxUses: options.maxUses,
      expiresInHours: options.expiresInHours
    });

    if (!created.ok || !created.data) {
      return { ok: false, status: 500, error: created.error || 'Failed to create invitation.' };
    }

    return {
      ok: true,
      invitation: created.data.invitation,
      inviteToken: created.data.inviteToken
    };
  }

  async listInvitations(
    roomId: string,
    actorId: string
  ): Promise<{ ok: true; invitations: WatchPartyInvitationSummary[] } | { ok: false; status: number; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, status: 404, error: 'Watch Party room not found.' };

    const actor = room.participants.find((p) => p.id === actorId);
    if (!actor || (!actor.isHost && !actor.isCoHost && room.hostId !== actorId)) {
      return { ok: false, status: 403, error: 'Only the host can view room invitations.' };
    }

    const res = await this.repository.listInvitations(room.id);
    if (!res.ok) {
      return { ok: false, status: 500, error: res.error || 'Failed to list invitations.' };
    }

    return { ok: true, invitations: res.data || [] };
  }

  async revokeInvitation(
    roomId: string,
    actorId: string,
    invitationId: string
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, status: 404, error: 'Watch Party room not found.' };
    if (!isValidUuid(invitationId)) return { ok: false, status: 400, error: 'Invalid invitation ID.' };

    const actor = room.participants.find((p) => p.id === actorId);
    if (!actor || (!actor.isHost && !actor.isCoHost && room.hostId !== actorId)) {
      return { ok: false, status: 403, error: 'Only the host can revoke room invitations.' };
    }

    const res = await this.repository.revokeInvitation(room.id, invitationId);
    if (!res.ok) {
      return { ok: false, status: 500, error: res.error || 'Failed to revoke invitation.' };
    }

    return { ok: true };
  }

  async submitReport(
    roomId: string,
    actorId: string,
    payload: {
      reportedParticipantId?: string;
      reportedMessageId?: string;
      reason: string;
      category?: string;
      details?: string;
    }
  ): Promise<{ ok: true; report: WatchPartyReportSummary } | { ok: false; status: number; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, status: 404, error: 'Watch Party room not found.' };

    const reporter =
      room.participants.find((p) => p.id === actorId) ||
      room.waitingRoom.find((p) => p.id === actorId);
    if (!reporter) {
      return { ok: false, status: 403, error: 'Only room participants can submit moderation reports.' };
    }

    const reason = sanitizeText(payload.reason, 200);
    if (!reason) {
      return { ok: false, status: 400, error: 'A report reason is required.' };
    }

    const target = payload.reportedParticipantId
      ? room.participants.find((p) => p.id === payload.reportedParticipantId)
      : undefined;

    const res = await this.repository.createReport({
      roomId: room.id,
      reportedParticipantId: target?.id || sanitizeText(payload.reportedParticipantId, 80) || undefined,
      reportedSupabaseUserId: target?.supabaseUserId,
      reportedProfileId: target?.profileId,
      reportedName: target?.name,
      reportedMessageId: sanitizeText(payload.reportedMessageId, 64) || undefined,
      reporterParticipantId: reporter.id,
      reporterSupabaseUserId: reporter.supabaseUserId,
      reporterProfileId: reporter.profileId,
      reporterName: reporter.name,
      reason,
      category: sanitizeText(payload.category, 40) || 'behavior',
      details: sanitizeText(payload.details, 600) || undefined
    });

    if (!res.ok || !res.data) {
      return { ok: false, status: 500, error: res.error || 'Failed to submit report.' };
    }

    return { ok: true, report: res.data };
  }

  async listReportsForHost(
    roomId: string,
    actorId: string
  ): Promise<{ ok: true; reports: WatchPartyReportSummary[] } | { ok: false; status: number; error: string }> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room) return { ok: false, status: 404, error: 'Watch Party room not found.' };

    const actor = room.participants.find((p) => p.id === actorId);
    if (!actor || (!actor.isHost && !actor.isCoHost && room.hostId !== actorId)) {
      return { ok: false, status: 403, error: 'Only the host can view room reports.' };
    }

    const res = await this.repository.listReports(room.id);
    if (!res.ok) {
      return { ok: false, status: 500, error: res.error || 'Failed to load room reports.' };
    }

    return { ok: true, reports: res.data || [] };
  }

  async getParticipantSocketIdsInRoom(roomId: string): Promise<Map<string, string>> {
    const room = await this.getRoomOrLoad(roomId);
    const map = new Map<string, string>();
    if (!room) return map;
    room.participants.forEach((p) => {
      if (p.socketId) map.set(p.id, p.socketId);
    });
    return map;
  }

  async isParticipantInRoom(roomId: string, participantId: string): Promise<boolean> {
    const room = await this.getRoomOrLoad(roomId);
    if (!room || room.status === 'ENDED' || room.status === 'EXPIRED' || room.status === 'CANCELLED') {
      return false;
    }
    return room.participants.some((p) => p.id === participantId);
  }

  async expireOrRemoveRoom(params: {
    roomId: string;
    status: 'EXPIRED' | 'ENDED';
    reason: string;
    force?: boolean;
    now?: number;
  }): Promise<{
    ok: boolean;
    removed: boolean;
    alreadyGone?: boolean;
    participantsAtCheck: number;
    room?: WatchPartyRoomInternal;
    error?: string;
  }> {
    const now = params.now ?? Date.now();
    const nowIso = new Date(now).toISOString();

    return this.withRoomLock(params.roomId, async () => {
      const room = await this.getRoomOrLoad(params.roomId);
      if (!room) {
        return {
          ok: true,
          removed: false,
          alreadyGone: true,
          participantsAtCheck: 0
        };
      }

      const activeCount = room.participants.length + room.waitingRoom.length;
      if (!params.force && activeCount > 0) {
        return {
          ok: true,
          removed: false,
          participantsAtCheck: activeCount,
          room
        };
      }

      this.clearRoomTimers(room.id);

      const env = getEnvironment();
      const persistRes = await this.repository.markRoomExpiredAndCleanTemporaryData({
        roomId: room.id,
        roomCode: room.roomCode,
        partyName: room.partyName,
        hostSupabaseUserId: room.hostSupabaseUserId,
        status: params.status,
        reason: params.reason,
        endedAtIso: room.endedAt || nowIso,
        expiredAtIso: nowIso,
        inactivityHours: Math.max(1, Math.round(env.inactivityExpirationMs / 3600_000))
      });

      if (!persistRes.ok) {
        return {
          ok: false,
          removed: false,
          participantsAtCheck: activeCount,
          room,
          error: persistRes.error || 'Failed to persist Watch Party cleanup to database.'
        };
      }

      room.status = params.status;
      room.endedAt = room.endedAt || nowIso;
      room.expiredAt = nowIso;
      room.expirationReason = params.reason;
      room.playbackState.playing = false;
      room.participants = [];
      room.waitingRoom = [];
      room.updatedAt = nowIso;

      this.recordExpiredTombstone(room, params.status, nowIso, params.reason);
      await this.store.delete(room.id);

      this.listeners.onRoomEnded?.({
        roomId: room.id,
        reason: params.reason
      });
      if (room.privacy === 'public') {
        this.listeners.onPublicDirectoryChanged?.();
      }

      return {
        ok: true,
        removed: true,
        participantsAtCheck: activeCount,
        room
      };
    });
  }

  async listAdminRooms(now = Date.now()): Promise<WatchPartyAdminRoomSummary[]> {
    const env = getEnvironment();
    const byId = new Map<string, WatchPartyAdminRoomSummary>();

    const mapRoom = (room: {
      id: string;
      roomCode: string;
      partyName: string;
      hostId?: string;
      hostName: string;
      hostSupabaseUserId?: string;
      hostIsGuest?: boolean;
      privacy: WatchPartyRoomInternal['privacy'];
      status: WatchPartyRoomInternal['status'];
      participantCount?: number;
      waitingCount?: number;
      maxParticipants?: number;
      selectedServer: WatchPartyRoomInternal['selectedServer'];
      content: WatchPartyRoomInternal['content'];
      createdAt: string;
      updatedAt: string;
      lastActivityAt: number;
      lastActiveAt: number;
      emptySince?: number | null;
      expiredAt?: string | null;
      expirationReason?: string | null;
      expiresAt: number;
    }): WatchPartyAdminRoomSummary => {
      const pCount = room.participantCount ?? 0;
      const wCount = room.waitingCount ?? 0;
      const totalActive = pCount + wCount;
      const isTerminal =
        room.status === 'EXPIRED' || room.status === 'ENDED' || room.status === 'CANCELLED';
      const inactivityElapsedMs = Math.max(0, now - (room.lastActivityAt || Date.parse(room.updatedAt) || now));
      const deadlineAt = (room.lastActivityAt || now) + env.inactivityExpirationMs;
      const timeRemainingMs = isTerminal
        ? 0
        : totalActive > 0
        ? null
        : Math.max(0, deadlineAt - now);
      const isAbandoned = !isTerminal && totalActive === 0;
      const isEligibleForCleanup =
        !isTerminal && totalActive === 0 && inactivityElapsedMs >= env.inactivityExpirationMs;

      return {
        id: room.id,
        roomCode: room.roomCode,
        partyName: room.partyName,
        hostId: room.hostId || 'host',
        hostName: room.hostName,
        hostSupabaseUserId: room.hostSupabaseUserId,
        hostIsGuest: Boolean(room.hostIsGuest),
        privacy: room.privacy,
        status: room.status,
        participantCount: pCount,
        waitingCount: wCount,
        maxParticipants: room.maxParticipants || env.maxRoomCapacity,
        selectedServer: room.selectedServer,
        content: room.content,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
        lastActivityAt: room.lastActivityAt,
        lastActiveAt: room.lastActiveAt || room.lastActivityAt,
        emptySince: room.emptySince ?? null,
        expiredAt: room.expiredAt || null,
        expirationReason: room.expirationReason || null,
        expiresAt: room.expiresAt,
        inactivityElapsedMs,
        timeRemainingMs,
        isAbandoned,
        isEligibleForCleanup
      };
    };

    const storeRooms = await this.store.listAll();
    for (const r of storeRooms) {
      byId.set(
        r.id,
        mapRoom({
          ...r,
          participantCount: r.participants.length,
          waitingCount: r.waitingRoom.length,
          maxParticipants: r.settings.maxParticipants
        })
      );
    }

    if (this.repository.isEnabled()) {
      const dbRooms = await this.repository.listRoomsForAdminCleanup(300);
      for (const r of dbRooms) {
        if (!byId.has(r.id)) {
          byId.set(
            r.id,
            mapRoom({
              ...r,
              participantCount: r.participants.length,
              waitingCount: r.waitingRoom.length,
              maxParticipants: r.settings.maxParticipants
            })
          );
        }
      }
    }

    for (const tomb of this.expiredTombstones.values()) {
      if (!byId.has(tomb.id)) {
        byId.set(
          tomb.id,
          mapRoom({
            ...tomb,
            participantCount: 0,
            waitingCount: 0
          })
        );
      }
    }

    return Array.from(byId.values()).sort((a, b) => {
      if (a.participantCount !== b.participantCount) return b.participantCount - a.participantCount;
      return b.lastActivityAt - a.lastActivityAt;
    });
  }

  private clearRoomTimers(roomId: string): void {
    this.clearHostGraceTimer(roomId);
    const prefix = `${roomId}:`;
    for (const [key, timer] of this.participantGraceTimers.entries()) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.participantGraceTimers.delete(key);
      }
    }
  }

  private recomputeAgeCeiling(room: WatchPartyRoomInternal): void {
    const band = computeStrictestAgeBand(room.participants.map((p) => p.maxAgeBand));
    room.effectiveMaxAgeBand = band;
    room.settings.effectiveMaxAgeBand = band;
  }

  private clearHostGraceTimer(roomId: string): void {
    const t = this.hostGraceTimers.get(roomId);
    if (t) {
      clearTimeout(t);
      this.hostGraceTimers.delete(roomId);
    }
  }

  private clearParticipantGraceTimer(roomId: string, participantId: string): void {
    const key = `${roomId}:${participantId}`;
    const t = this.participantGraceTimers.get(key);
    if (t) {
      clearTimeout(t);
      this.participantGraceTimers.delete(key);
    }
  }
}
