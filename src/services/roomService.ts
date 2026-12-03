import { getEnvironment } from '../config/environment.js';
import { isSupportedWatchPartyProvider } from '../config/providerRegistry.js';
import {
  AuthenticatedMemberContext,
  CreateRoomInput,
  JoinRoomInput
} from '../types/participant.js';
import {
  WatchPartyChatMessage,
  WatchPartyParticipantRecord,
  WatchPartyPermissions,
  WatchPartyPublicSummary,
  WatchPartyQueueItem,
  WatchPartyRoomInternal,
  WatchPartyRoomSnapshot
} from '../types/room.js';
import { PlaybackCommandInput, PlaybackSyncEventPayload, QuickReactionBroadcast } from '../types/events.js';
import {
  generateEntityId,
  generateParticipantId,
  generateRoomCode,
  generateRoomId,
  hashRoomPassword,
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
  private listeners: RoomServiceEventListener = {};

  constructor(private readonly store: IRoomStore) {}

  setEventListeners(listeners: RoomServiceEventListener): void {
    this.listeners = listeners;
  }

  clearAllTimers(): void {
    this.hostGraceTimers.forEach((timer) => clearTimeout(timer));
    this.hostGraceTimers.clear();
    this.participantGraceTimers.forEach((timer) => clearTimeout(timer));
    this.participantGraceTimers.clear();
  }

  toSnapshot(room: WatchPartyRoomInternal): WatchPartyRoomSnapshot {
    const publicHostId = room.hostId;
    return {
      id: room.id,
      roomCode: room.roomCode,
      partyName: room.partyName,
      hostId: publicHostId,
      hostProfileId: room.hostProfileId,
      hostName: room.hostName,
      hostAvatar: room.hostAvatar,
      content: room.content,
      privacy: room.privacy,
      status: room.status,
      hasPassword: Boolean(room.passwordHash),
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
      chat: room.chat.slice(-100),
      activityLog: room.activityLog.slice(-50),
      customLink: room.settings.customLink,
      customCode: room.roomCode,
      selectedServer: room.selectedServer,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt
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
    const rooms = await this.store.listPublic();
    return rooms
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, 40)
      .map((r) => this.toPublicSummary(r));
  }

  async getPreviewByCodeOrId(codeOrId: string): Promise<{
    exists: boolean;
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
    const room = await this.store.getByCodeOrId(codeOrId);
    if (!room) return { exists: false };

    return {
      exists: true,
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
  ): Promise<{
    room: WatchPartyRoomSnapshot;
    participant: WatchPartyParticipantRecord;
    sessionToken: string;
    tokenExpiresAt: number;
  }> {
    const env = getEnvironment();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    const roomId = generateRoomId();
    let roomCode = generateRoomCode();
    // Guarantee uniqueness against active rooms
    for (let i = 0; i < 5; i++) {
      const existing = await this.store.getByCodeOrId(roomCode);
      if (!existing) break;
      roomCode = generateRoomCode();
    }

    const isGuest = !verifiedMember && input.host.isGuest !== false;
    const hostParticipantId = verifiedMember?.userId || input.host.participantId || generateParticipantId(isGuest);
    const hostProfileId = input.host.profileId || hostParticipantId;
    const hostName = normalizeDisplayName(input.host.name, isGuest ? 'Guest Host' : 'ULTRA+ Host');
    const server: 'vidzen' | 'moviesapi' = isSupportedWatchPartyProvider(input.server)
      ? input.server
      : 'vidzen';

    const maxParticipants = Math.max(
      2,
      Math.min(env.maxRoomCapacity, input.maxParticipants || env.maxRoomCapacity)
    );

    const hostParticipant: WatchPartyParticipantRecord = {
      id: hostParticipantId,
      profileId: hostProfileId,
      supabaseUserId: verifiedMember?.userId,
      isGuest,
      name: hostName,
      avatar: input.host.avatar,
      role: 'host',
      isHost: true,
      isCoHost: false,
      joinedAt: nowIso,
      lastSeenAt: now,
      status: 'connected',
      isMuted: true,
      isCameraOn: false,
      isSpeaking: false,
      micAllowedByHost: true,
      cameraAllowedByHost: true,
      maxAgeBand: input.host.maxAgeBand,
      ratingRegion: input.host.ratingRegion
    };

    const passwordHash = input.password ? hashRoomPassword(input.password) : null;
    const effectiveMaxAgeBand = computeStrictestAgeBand([input.host.maxAgeBand]);

    const room: WatchPartyRoomInternal = {
      id: roomId,
      roomCode,
      partyName: input.partyName || `${hostName}'s Cinema Room`,
      hostId: hostParticipantId,
      hostProfileId,
      hostName,
      hostAvatar: input.host.avatar,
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
          id: generateEntityId('msg'),
          senderId: 'system',
          senderName: 'ULTRA+ Cinema',
          isHost: false,
          message: `Room ${roomCode} created by ${hostName}. Sync engine ready.`,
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
      emptySince: null,
      expiresAt: now + env.roomTtlMs
    };

    await this.store.save(room);

    const { token, expiresAt } = issueRoomSessionToken({
      participantId: hostParticipantId,
      profileId: hostProfileId,
      roomId: room.id,
      roomCode: room.roomCode,
      role: 'host',
      isGuest,
      supabaseUserId: verifiedMember?.userId
    });

    if (room.privacy === 'public') {
      this.listeners.onPublicDirectoryChanged?.();
    }

    return {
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
        status: 'error' | 'locked' | 'ended' | 'full' | 'password_required' | 'invalid_password' | 'banned';
        error: string;
      }
  > {
    const room = await this.store.getByCodeOrId(codeOrId);
    if (!room) {
      return { status: 'error', error: 'Watch Party room not found or expired.' };
    }

    if (room.status === 'ENDED' || room.status === 'CANCELLED') {
      return { status: 'ended', error: 'This Watch Party has already ended.' };
    }

    const isGuest = !verifiedMember && input.isGuest !== false;
    const candidateId = verifiedMember?.userId || input.participantId || generateParticipantId(isGuest);
    const existingParticipant = room.participants.find((p) => p.id === candidateId);

    if (room.bannedIds.includes(candidateId)) {
      return { status: 'banned', error: 'You have been removed from this Watch Party by the host.' };
    }

    // Check password for new entrants (reconnecting existing participant bypasses password prompt)
    if (!existingParticipant && room.passwordHash) {
      if (!input.password) {
        return { status: 'password_required', error: 'A room password is required to join.' };
      }
      if (!verifyRoomPassword(input.password, room.passwordHash)) {
        return { status: 'invalid_password', error: 'Incorrect room password.' };
      }
    }

    if (!existingParticipant) {
      if (room.status === 'LOCKED') {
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
    const displayName = normalizeDisplayName(input.name, isGuest ? 'Guest Viewer' : 'ULTRA+ Member');
    const profileId = input.profileId || candidateId;

    if (existingParticipant) {
      this.clearParticipantGraceTimer(room.id, existingParticipant.id);
      if (room.hostId === existingParticipant.id) {
        this.clearHostGraceTimer(room.id);
      }

      existingParticipant.name = displayName;
      existingParticipant.profileId = profileId;
      existingParticipant.avatar = input.avatar ?? existingParticipant.avatar;
      existingParticipant.lastSeenAt = now;
      existingParticipant.status = 'connected';
      if (input.maxAgeBand) existingParticipant.maxAgeBand = input.maxAgeBand;
      if (input.ratingRegion) existingParticipant.ratingRegion = input.ratingRegion;

      this.recomputeAgeCeiling(room);
      room.emptySince = null;
      room.updatedAt = nowIso;
      room.lastActivityAt = now;
      await this.store.save(room);

      const { token, expiresAt } = issueRoomSessionToken({
        participantId: existingParticipant.id,
        profileId: existingParticipant.profileId,
        roomId: room.id,
        roomCode: room.roomCode,
        role: existingParticipant.role,
        isGuest: existingParticipant.isGuest,
        supabaseUserId: verifiedMember?.userId
      });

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
      avatar: input.avatar,
      role: 'participant',
      isHost: false,
      isCoHost: false,
      joinedAt: nowIso,
      lastSeenAt: now,
      status: room.settings.permissions.hostApprovalRequired ? 'waiting_approval' : 'connected',
      isMuted: true,
      isCameraOn: false,
      isSpeaking: false,
      micAllowedByHost: room.settings.permissions.globalMicAllowed,
      cameraAllowedByHost: room.settings.permissions.globalCameraAllowed,
      maxAgeBand: input.maxAgeBand,
      ratingRegion: input.ratingRegion
    };

    if (room.settings.permissions.hostApprovalRequired) {
      if (!room.waitingRoom.some((p) => p.id === participant.id)) {
        room.waitingRoom.push(participant);
      }
      room.updatedAt = nowIso;
      room.lastActivityAt = now;
      await this.store.save(room);

      const { token, expiresAt } = issueRoomSessionToken({
        participantId: participant.id,
        profileId: participant.profileId,
        roomId: room.id,
        roomCode: room.roomCode,
        role: 'participant',
        isGuest,
        supabaseUserId: verifiedMember?.userId
      });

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
    room.chat = [
      ...room.chat.slice(-99),
      {
        id: generateEntityId('msg'),
        senderId: 'system',
        senderName: 'ULTRA+ Cinema',
        isHost: false,
        message: `${displayName} joined the cinema room.`,
        createdAt: nowIso
      }
    ];
    room.updatedAt = nowIso;
    room.lastActivityAt = now;
    await this.store.save(room);

    if (room.privacy === 'public') {
      this.listeners.onPublicDirectoryChanged?.();
    }

    const { token, expiresAt } = issueRoomSessionToken({
      participantId: participant.id,
      profileId: participant.profileId,
      roomId: room.id,
      roomCode: room.roomCode,
      role: 'participant',
      isGuest,
      supabaseUserId: verifiedMember?.userId
    });

    return {
      status: 'joined',
      room: this.toSnapshot(room),
      participant,
      sessionToken: token,
      tokenExpiresAt: expiresAt
    };
  }

  async attachSocket(roomId: string, participantId: string, socketId: string): Promise<WatchPartyRoomSnapshot | null> {
    const room = await this.store.getById(roomId);
    if (!room || room.status === 'ENDED') return null;

    this.clearParticipantGraceTimer(room.id, participantId);
    const participant = room.participants.find((p) => p.id === participantId);
    if (participant) {
      participant.socketId = socketId;
      participant.status = 'connected';
      participant.lastSeenAt = Date.now();
      if (room.hostId === participantId) {
        this.clearHostGraceTimer(room.id);
      }
      room.emptySince = null;
      await this.store.save(room);
    }

    const waiting = room.waitingRoom.find((p) => p.id === participantId);
    if (waiting) {
      waiting.socketId = socketId;
      waiting.lastSeenAt = Date.now();
      await this.store.save(room);
    }

    return this.toSnapshot(room);
  }

  async handleSocketDisconnect(roomId: string, participantId: string, socketId: string): Promise<{
    room?: WatchPartyRoomSnapshot;
    graceStarted?: boolean;
  }> {
    const room = await this.store.getById(roomId);
    if (!room || room.status === 'ENDED') return {};

    const participant = room.participants.find((p) => p.id === participantId);
    if (!participant || (participant.socketId && participant.socketId !== socketId)) {
      return {};
    }

    participant.socketId = null;
    participant.status = 'reconnecting';
    participant.isSpeaking = false;
    participant.lastSeenAt = Date.now();
    await this.store.save(room);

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
    const room = await this.store.getById(roomId);
    if (!room || room.status === 'ENDED') return {};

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

    if (room.participants.length === 0) {
      this.clearHostGraceTimer(room.id);
      room.emptySince = now;
      room.playbackState.playing = false;
      room.updatedAt = nowIso;
      room.lastActivityAt = now;
      await this.store.save(room);
      if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();
      return { room: this.toSnapshot(room), ended: false };
    }

    let hostChanged: { newHostId: string; newHostName: string; previousHostId: string } | undefined;
    if (room.hostId === participantId) {
      this.clearHostGraceTimer(room.id);
      const promoted = this.promoteNextHost(room, participantId, 'host_left');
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
    room.lastActivityAt = now;
    await this.store.save(room);
    if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();

    return {
      room: this.toSnapshot(room),
      ended: false,
      hostChanged
    };
  }

  private async finalizeHostDisconnect(roomId: string, hostId: string): Promise<void> {
    this.hostGraceTimers.delete(roomId);
    const room = await this.store.getById(roomId);
    if (!room || room.status === 'ENDED') return;
    const host = room.participants.find((p) => p.id === hostId);
    if (host && host.status === 'connected' && host.socketId) return;

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    room.participants = room.participants.filter((p) => p.id !== hostId);

    if (room.participants.length === 0) {
      room.emptySince = now;
      room.playbackState.playing = false;
      room.updatedAt = nowIso;
      await this.store.save(room);
      if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();
      return;
    }

    const promoted = this.promoteNextHost(room, hostId, 'host_disconnected_grace_expired');
    this.recomputeAgeCeiling(room);
    room.updatedAt = nowIso;
    room.lastActivityAt = now;
    await this.store.save(room);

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
    const room = await this.store.getById(roomId);
    if (!room || room.status === 'ENDED') return;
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
    await this.store.save(room);
    if (room.privacy === 'public') this.listeners.onPublicDirectoryChanged?.();
  }

  /**
   * Deterministic Host Promotion Policy:
   * 1. Connected co-hosts ordered by earliest joinedAt
   * 2. Connected participants ordered by earliest joinedAt
   * 3. Any remaining participant ordered by earliest joinedAt
   */
  private promoteNextHost(
    room: WatchPartyRoomInternal,
    previousHostId: string,
    reason: 'transferred' | 'host_disconnected_grace_expired' | 'host_left'
  ): WatchPartyParticipantRecord | null {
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
    room.hostProfileId = winner.profileId;
    room.hostName = winner.name;
    room.hostAvatar = winner.avatar;

    const nowIso = new Date().toISOString();
    const messageText =
      reason === 'transferred'
        ? `Host role transferred to ${winner.name}.`
        : `${winner.name} is now the Watch Party host.`;

    room.chat = [
      ...room.chat.slice(-99),
      {
        id: generateEntityId('msg'),
        senderId: 'system',
        senderName: 'ULTRA+ Cinema',
        isHost: false,
        message: messageText,
        createdAt: nowIso
      }
    ];
    room.activityLog = [
      ...room.activityLog.slice(-49),
      {
        id: generateEntityId('act'),
        text: messageText,
        timestamp: nowIso,
        type: 'status'
      }
    ];

    return winner;
  }

  async processPlaybackCommand(
    roomId: string,
    actorId: string,
    input: PlaybackCommandInput
  ): Promise<{ ok: true; event: PlaybackSyncEventPayload; snapshot: WatchPartyRoomSnapshot } | { ok: false; error: string }> {
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.status === 'ENDED') return { ok: false, error: 'Watch Party has ended.' };

    const actor = room.participants.find((p) => p.id === actorId);
    if (!actor) return { ok: false, error: 'Only joined room participants can access playback.' };

    const isAuthorizedController =
      actor.isHost || actor.isCoHost || room.settings.permissions.followersCanControlPlayback;

    // Non-controllers may only report heartbeat telemetry of their own position? No, playback state authority stays restricted.
    if (!isAuthorizedController) {
      return { ok: false, error: 'Only the host can control synchronized playback for this room.' };
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const cleanTime = clampPlaybackTime(input.time);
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
        room.playbackState.seasonNumber = nextSeason;
        room.playbackState.episodeNumber = nextEpisode;
        room.playbackState.currentTime = cleanTime;
      }
    }

    if (input.action !== 'buffer') {
      room.playbackState.currentTime = cleanTime;
      room.playbackState.playbackRate = cleanRate;
      if (input.seasonNumber !== undefined && room.content.type === 'tv') {
        room.playbackState.seasonNumber = Math.max(0, Math.floor(Number(input.seasonNumber)));
      }
      if (input.episodeNumber !== undefined && room.content.type === 'tv') {
        room.playbackState.episodeNumber = Math.max(1, Math.floor(Number(input.episodeNumber)));
      }
    }

    room.playbackState.revision += 1;
    room.playbackState.updatedAt = now;
    room.playbackState.serverUpdatedAt = now;
    room.playbackState.updatedBy = actor.name;
    room.playbackState.updatedById = actor.id;
    room.playbackState.commandId = sanitizeText(input.commandId, 64) || generateEntityId('cmd');
    actor.currentPlaybackTime = cleanTime;
    room.updatedAt = nowIso;
    room.lastActivityAt = now;

    await this.store.save(room);

    const payload: PlaybackSyncEventPayload = {
      roomId: room.id,
      action: input.action,
      time: room.playbackState.currentTime,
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

  async appendChatMessage(
    roomId: string,
    senderId: string,
    text: string,
    isSpoiler = false
  ): Promise<{ ok: true; message: WatchPartyChatMessage } | { ok: false; error: string }> {
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.status === 'ENDED') return { ok: false, error: 'Watch Party has ended.' };
    if (!room.settings.chatAvailable) return { ok: false, error: 'Chat is disabled by the host.' };

    const sender = room.participants.find((p) => p.id === senderId);
    if (!sender) return { ok: false, error: 'You are not a participant in this room.' };

    const cleanMessage = sanitizeText(text, 500);
    if (!cleanMessage) return { ok: false, error: 'Message cannot be empty.' };

    const now = Date.now();
    const msg: WatchPartyChatMessage = {
      id: generateEntityId('msg'),
      senderId: sender.id,
      senderName: sender.name,
      senderAvatar: sender.avatar,
      isHost: sender.isHost,
      isCoHost: sender.isCoHost,
      isGuest: sender.isGuest,
      message: cleanMessage,
      isSpoiler: Boolean(isSpoiler),
      createdAt: new Date(now).toISOString()
    };

    room.chat = [...room.chat, msg].slice(-100);
    room.updatedAt = msg.createdAt;
    room.lastActivityAt = now;
    await this.store.save(room);

    return { ok: true, message: msg };
  }

  async createReaction(
    roomId: string,
    participantId: string,
    emoji: string
  ): Promise<{ ok: true; reaction: QuickReactionBroadcast } | { ok: false; error: string }> {
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    const sender = room.participants.find((p) => p.id === participantId);
    if (!sender) return { ok: false, error: 'Not in room.' };

    const cleanEmoji = sanitizeText(emoji, 12);
    if (!cleanEmoji) return { ok: false, error: 'Reaction emoji required.' };

    room.lastActivityAt = Date.now();
    return {
      ok: true,
      reaction: {
        id: generateEntityId('react'),
        roomId: room.id,
        emoji: cleanEmoji,
        participantId: sender.id,
        participantName: sender.name,
        timestamp: Date.now()
      }
    };
  }

  async updateMediaState(
    roomId: string,
    participantId: string,
    state: { isMuted: boolean; isCameraOn: boolean; isSpeaking?: boolean }
  ): Promise<{
    ok: true;
    payload: {
      roomId: string;
      participantId: string;
      isMuted: boolean;
      isCameraOn: boolean;
      isSpeaking: boolean;
      micAllowedByHost: boolean;
      cameraAllowedByHost: boolean;
    };
  } | { ok: false; error: string }> {
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    const participant = room.participants.find((p) => p.id === participantId);
    if (!participant) return { ok: false, error: 'Not in room.' };

    const effectiveMicAllowed = participant.isHost ? true : participant.micAllowedByHost && room.settings.permissions.globalMicAllowed;
    const effectiveCamAllowed = participant.isHost ? true : participant.cameraAllowedByHost && room.settings.permissions.globalCameraAllowed;

    participant.isMuted = effectiveMicAllowed ? Boolean(state.isMuted) : true;
    participant.isCameraOn = effectiveCamAllowed ? Boolean(state.isCameraOn) : false;
    participant.isSpeaking = participant.isMuted ? false : Boolean(state.isSpeaking);
    participant.lastSeenAt = Date.now();

    await this.store.save(room);

    return {
      ok: true,
      payload: {
        roomId: room.id,
        participantId: participant.id,
        isMuted: participant.isMuted,
        isCameraOn: participant.isCameraOn,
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
      locked?: boolean;
    }
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot } | { ok: false; error: string }> {
    const room = await this.store.getById(roomId);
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
    if (typeof updates.locked === 'boolean' && room.status !== 'ENDED') {
      room.status = updates.locked ? 'LOCKED' : room.playbackState.playing ? 'LIVE' : 'OPEN';
      room.lockedAt = updates.locked ? nowIso : null;
    }

    room.updatedAt = nowIso;
    room.lastActivityAt = now;
    await this.store.save(room);
    this.listeners.onPublicDirectoryChanged?.();

    return { ok: true, snapshot: this.toSnapshot(room) };
  }

  async admitWaitingParticipant(
    roomId: string,
    actorId: string,
    targetId: string
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot; targetSocketId?: string | null } | { ok: false; error: string }> {
    const room = await this.store.getById(roomId);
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
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Host authorization required.' };

    const target = room.waitingRoom.find((p) => p.id === targetId);
    room.waitingRoom = room.waitingRoom.filter((p) => p.id !== targetId);
    room.updatedAt = new Date().toISOString();
    await this.store.save(room);

    return {
      ok: true,
      snapshot: this.toSnapshot(room),
      targetSocketId: target?.socketId
    };
  }

  async kickParticipant(
    roomId: string,
    actorId: string,
    targetId: string
  ): Promise<{ ok: true; snapshot: WatchPartyRoomSnapshot; targetSocketId?: string | null } | { ok: false; error: string }> {
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the host can remove participants.' };
    if (targetId === actorId) return { ok: false, error: 'Host cannot kick themselves.' };

    const target = room.participants.find((p) => p.id === targetId);
    if (!target) return { ok: false, error: 'Participant not found in room.' };

    this.clearParticipantGraceTimer(room.id, targetId);
    room.participants = room.participants.filter((p) => p.id !== targetId);
    if (!room.bannedIds.includes(targetId)) {
      room.bannedIds.push(targetId);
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
    const room = await this.store.getById(roomId);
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
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the current host can transfer host control.' };

    const target = room.participants.find((p) => p.id === targetId);
    if (!target) return { ok: false, error: 'Target participant is not in the room.' };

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
    room.hostProfileId = target.profileId;
    room.hostName = target.name;
    room.hostAvatar = target.avatar;

    const nowIso = new Date().toISOString();
    room.chat = [
      ...room.chat.slice(-99),
      {
        id: generateEntityId('msg'),
        senderId: 'system',
        senderName: 'ULTRA+ Cinema',
        isHost: false,
        message: `${target.name} is now the Watch Party host.`,
        createdAt: nowIso
      }
    ];
    room.updatedAt = nowIso;
    await this.store.save(room);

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
    const room = await this.store.getById(roomId);
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.hostId !== actorId) return { ok: false, error: 'Only the host can end this Watch Party.' };

    this.clearHostGraceTimer(room.id);
    const nowIso = new Date().toISOString();
    room.status = 'ENDED';
    room.endedAt = nowIso;
    room.playbackState.playing = false;
    room.updatedAt = nowIso;
    await this.store.save(room);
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
    const room = await this.store.getById(roomId);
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
    room.lastActivityAt = now;
    await this.store.save(room);

    return { ok: true, snapshot: this.toSnapshot(room) };
  }

  async getParticipantSocketIdsInRoom(roomId: string): Promise<Map<string, string>> {
    const room = await this.store.getById(roomId);
    const map = new Map<string, string>();
    if (!room) return map;
    room.participants.forEach((p) => {
      if (p.socketId) map.set(p.id, p.socketId);
    });
    return map;
  }

  async isParticipantInRoom(roomId: string, participantId: string): Promise<boolean> {
    const room = await this.store.getById(roomId);
    if (!room || room.status === 'ENDED') return false;
    return room.participants.some((p) => p.id === participantId);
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
