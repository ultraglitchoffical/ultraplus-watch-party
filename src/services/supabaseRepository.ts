import {
  WatchPartyChatMessage,
  WatchPartyCleanupLogEntry,
  WatchPartyContentSummary,
  WatchPartyInvitationSummary,
  WatchPartyParticipantRecord,
  WatchPartyReportSummary,
  WatchPartyRoomInternal
} from '../types/room.js';
import {
  generateEntityId,
  generateInviteToken,
  generateUuid,
  hashOpaqueToken,
  isValidUuid
} from '../utils/identifiers.js';
import { getEnvironment } from '../config/environment.js';
import { getSupabaseAdminClient } from './supabaseClient.js';

export interface ProfileVerificationResult {
  ok: boolean;
  profileId?: string;
  resolvedName?: string;
  resolvedAvatar?: string;
  maxAgeBand?: WatchPartyParticipantRecord['maxAgeBand'];
  ratingRegion?: string;
  error?: string;
}

export interface PersistenceResult<T = undefined> {
  ok: boolean;
  error?: string;
  code?: string;
  data?: T;
}

function safeIso(raw: unknown, fallbackNow = Date.now()): string {
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Date.parse(raw))) {
    return new Date(raw).toISOString();
  }
  return new Date(fallbackNow).toISOString();
}

function normalizeAgeBand(raw: unknown): WatchPartyParticipantRecord['maxAgeBand'] | undefined {
  if (raw === 'G' || raw === '7+' || raw === '13+' || raw === '16+' || raw === '18+') {
    return raw;
  }
  return undefined;
}

function mapDbMessageRow(row: any): WatchPartyChatMessage {
  const senderParticipantId =
    typeof row.participant_id === 'string' && row.participant_id.trim()
      ? row.participant_id.trim()
      : typeof row.sender_id === 'string' && row.sender_id.trim()
      ? row.sender_id.trim()
      : 'system';

  return {
    id: String(row.id),
    senderId: senderParticipantId,
    ...(isValidUuid(row.sender_id) ? { senderSupabaseUserId: row.sender_id } : {}),
    ...(typeof row.profile_id === 'string' ? { senderProfileId: row.profile_id } : {}),
    senderName: String(row.sender_name || 'ULTRA+ Viewer'),
    ...(typeof row.sender_avatar === 'string' && row.sender_avatar ? { senderAvatar: row.sender_avatar } : {}),
    isHost: Boolean(row.is_host),
    isCoHost: Boolean(row.is_co_host),
    isGuest: Boolean(row.is_guest),
    message: String(row.message || ''),
    messageType: row.message_type === 'system' ? 'system' : 'chat',
    isSpoiler: Boolean(row.is_spoiler),
    createdAt: safeIso(row.created_at)
  };
}

function mapDbMemberRow(row: any): WatchPartyParticipantRecord {
  const participantId =
    (typeof row.participant_id === 'string' && row.participant_id.trim()) ||
    (isValidUuid(row.user_id) ? row.user_id : String(row.id));

  const role: 'host' | 'cohost' | 'participant' =
    row.role === 'host' || row.is_host
      ? 'host'
      : row.role === 'cohost' || row.is_co_host
      ? 'cohost'
      : 'participant';

  const statusRaw = String(row.status || 'connected');
  const status: WatchPartyParticipantRecord['status'] =
    statusRaw === 'waiting_approval'
      ? 'waiting_approval'
      : statusRaw === 'reconnecting'
      ? 'reconnecting'
      : statusRaw === 'out_of_sync'
      ? 'out_of_sync'
      : 'connected';

  return {
    id: participantId,
    profileId: typeof row.profile_id === 'string' && row.profile_id ? row.profile_id : participantId,
    ...(isValidUuid(row.user_id) ? { supabaseUserId: row.user_id } : {}),
    isGuest: Boolean(row.is_guest ?? !isValidUuid(row.user_id)),
    name: String(row.display_name || row.guest_name || 'ULTRA+ Viewer'),
    ...(typeof row.avatar === 'string' && row.avatar ? { avatar: row.avatar } : {}),
    role,
    isHost: role === 'host',
    isCoHost: role === 'cohost',
    joinedAt: safeIso(row.joined_at),
    lastSeenAt: row.last_seen_at ? Date.parse(row.last_seen_at) || Date.now() : Date.now(),
    socketId: null,
    status,
    isMuted: row.is_muted !== false,
    isCameraOn: Boolean(row.is_camera_on),
    isSpeaking: false,
    micAllowedByHost: row.mic_allowed_by_host !== false,
    cameraAllowedByHost: row.camera_allowed_by_host !== false,
    maxAgeBand: normalizeAgeBand(row.max_age_band),
    ratingRegion: typeof row.rating_region === 'string' ? row.rating_region : undefined
  };
}

export class SupabaseWatchPartyRepository {
  isEnabled(): boolean {
    return getSupabaseAdminClient() !== null;
  }

  /**
   * Verifies that an authenticated user owns the requested ULTRA+ profile (never trusting client-supplied IDs).
   * Respects profile watch_party_identity and privacy_settings.showWatchPartyIdentity when present.
   */
  async verifyAuthenticatedProfile(
    supabaseUserId: string,
    requestedProfileId?: string
  ): Promise<ProfileVerificationResult> {
    const client = getSupabaseAdminClient();
    if (!client) {
      return { ok: true, profileId: requestedProfileId || supabaseUserId };
    }

    try {
      const { data: rows, error } = await client
        .from('profiles')
        .select(
          'id,profile_id,user_id,name,display_name,username,avatar,custom_avatar_url,watch_party_identity,privacy_settings,age_band,rating_region,is_kids'
        )
        .eq('user_id', supabaseUserId);

      if (error) {
        return { ok: false, error: `Failed to verify ULTRA+ profile ownership: ${error.message}` };
      }

      const userProfiles = Array.isArray(rows) ? rows : [];

      if (requestedProfileId && requestedProfileId !== supabaseUserId) {
        const ownedMatch = userProfiles.find(
          (p: any) => p.profile_id === requestedProfileId || p.id === requestedProfileId
        );

        if (!ownedMatch) {
          return {
            ok: false,
            error: 'Requested ULTRA+ profile does not belong to your authenticated account.'
          };
        }

        const wpIdentity = ownedMatch.watch_party_identity || {};
        const showIdentity = ownedMatch.privacy_settings?.showWatchPartyIdentity !== false;
        let resolvedName: string = ownedMatch.display_name || ownedMatch.name || 'ULTRA+ Member';

        if (showIdentity) {
          if (wpIdentity.displayNameType === 'custom' && typeof wpIdentity.customPartyName === 'string' && wpIdentity.customPartyName.trim()) {
            resolvedName = wpIdentity.customPartyName.trim();
          } else if (wpIdentity.displayNameType === 'username' && typeof ownedMatch.username === 'string' && ownedMatch.username.trim()) {
            resolvedName = ownedMatch.username.trim();
          }
        }

        const resolvedAvatar =
          showIdentity && wpIdentity.avatarType === 'temporary' && typeof wpIdentity.temporaryAvatarUrl === 'string' && wpIdentity.temporaryAvatarUrl.trim()
            ? wpIdentity.temporaryAvatarUrl.trim()
            : typeof ownedMatch.custom_avatar_url === 'string' && ownedMatch.custom_avatar_url.trim()
            ? ownedMatch.custom_avatar_url.trim()
            : typeof ownedMatch.avatar === 'string' && ownedMatch.avatar.trim()
            ? ownedMatch.avatar.trim()
            : undefined;

        return {
          ok: true,
          profileId: String(ownedMatch.profile_id || ownedMatch.id),
          resolvedName,
          resolvedAvatar,
          maxAgeBand: normalizeAgeBand(ownedMatch.age_band) || (ownedMatch.is_kids ? '7+' : undefined),
          ratingRegion: typeof ownedMatch.rating_region === 'string' ? ownedMatch.rating_region : undefined
        };
      }

      const defaultProfile = userProfiles[0];
      if (defaultProfile) {
        return {
          ok: true,
          profileId: String(defaultProfile.profile_id || defaultProfile.id),
          resolvedName: defaultProfile.display_name || defaultProfile.name || undefined,
          resolvedAvatar: defaultProfile.custom_avatar_url || defaultProfile.avatar || undefined,
          maxAgeBand: normalizeAgeBand(defaultProfile.age_band) || (defaultProfile.is_kids ? '7+' : undefined),
          ratingRegion: typeof defaultProfile.rating_region === 'string' ? defaultProfile.rating_region : undefined
        };
      }

      return { ok: true, profileId: supabaseUserId };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Profile ownership verification failed.' };
    }
  }

  /**
   * Atomically creates watch_parties + host watch_party_members + watch_party_sessions + system message.
   * Uses create_watch_party_with_host RPC when available, or compensation delete on sequential fallback failure.
   */
  async createRoomAtomic(
    room: WatchPartyRoomInternal,
    hostParticipant: WatchPartyParticipantRecord,
    sessionToken: string,
    sessionExpiresAt: number
  ): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true };

    const sessionId = generateUuid();
    const sessionTokenHash = hashOpaqueToken(sessionToken);
    const systemMsg = room.chat[0];
    const systemMsgId = systemMsg && isValidUuid(systemMsg.id) ? systemMsg.id : generateUuid();
    const hostUserUuid = isValidUuid(hostParticipant.supabaseUserId) ? hostParticipant.supabaseUserId : null;

    try {
      const rpcRes = await client.rpc('create_watch_party_with_host', {
        p_party_id: room.id,
        p_room_code: room.roomCode,
        p_title: room.content.title || room.partyName,
        p_party_name: room.partyName,
        p_host_user_id: hostUserUuid,
        p_host_participant_id: hostParticipant.id,
        p_host_profile_id: hostParticipant.profileId,
        p_host_name: hostParticipant.name,
        p_host_avatar: hostParticipant.avatar || null,
        p_host_is_guest: hostParticipant.isGuest,
        p_media_id: String(room.content.tmdbId || room.content.id),
        p_media_type: room.content.type,
        p_is_private: room.privacy === 'private',
        p_status: room.status,
        p_max_participants: room.settings.maxParticipants,
        p_password_hash: room.passwordHash || null,
        p_selected_server: room.selectedServer,
        p_effective_max_age_band: room.effectiveMaxAgeBand || null,
        p_rating_region: hostParticipant.ratingRegion || null,
        p_content_snapshot: room.content,
        p_settings: room.settings,
        p_playback_state: room.playbackState,
        p_activity_log: room.activityLog,
        p_expires_at: new Date(room.expiresAt).toISOString(),
        p_system_message_id: systemMsgId,
        p_system_message: systemMsg?.message || `Room ${room.roomCode} created by ${hostParticipant.name}.`,
        p_session_id: sessionId,
        p_session_token_hash: sessionTokenHash,
        p_session_expires_at: new Date(sessionExpiresAt).toISOString()
      });

      if (!rpcRes.error) {
        return { ok: true };
      }

      // If RPC function is not deployed yet, fall back with strict compensation rollback
      const errCode = String(rpcRes.error.code || '');
      const isMissingRpc =
        errCode === 'PGRST202' ||
        errCode === '42883' ||
        /create_watch_party_with_host/i.test(String(rpcRes.error.message || ''));

      if (!isMissingRpc) {
        return {
          ok: false,
          code: errCode,
          error: rpcRes.error.message || 'Atomic Watch Party database creation failed.'
        };
      }
    } catch {
      // Proceed to sequential fallback with rollback guard
    }

    // Sequential fallback WITH rollback compensation to guarantee zero orphaned rooms
    const baseInsert = {
      id: room.id,
      room_code: room.roomCode,
      title: room.content.title || room.partyName,
      party_name: room.partyName,
      description: room.description || '',
      host_id: hostUserUuid,
      host_participant_id: hostParticipant.id,
      host_profile_id: hostParticipant.profileId,
      host_name: hostParticipant.name,
      host_avatar: hostParticipant.avatar || null,
      host_is_guest: hostParticipant.isGuest,
      media_id: String(room.content.tmdbId || room.content.id),
      media_type: room.content.type,
      is_private: room.privacy === 'private',
      status: room.status,
      max_participants: room.settings.maxParticipants,
      password_hash: room.passwordHash || null,
      selected_server: room.selectedServer,
      effective_max_age_band: room.effectiveMaxAgeBand || null,
      content_snapshot: room.content,
      settings: room.settings,
      playback_state: room.playbackState,
      queue: room.settings.queue || [],
      activity_log: room.activityLog,
      expires_at: new Date(room.expiresAt).toISOString(),
      created_at: room.createdAt,
      updated_at: room.updatedAt
    };

    let { error: partyErr } = await client.from('watch_parties').insert({
      ...baseInsert,
      last_activity_at: new Date(room.lastActivityAt).toISOString(),
      last_active_at: new Date(room.lastActiveAt || room.lastActivityAt).toISOString()
    });

    if (
      partyErr &&
      (String(partyErr.code || '') === '42703' ||
        String(partyErr.code || '') === 'PGRST204' ||
        /last_activity_at|last_active_at/i.test(String(partyErr.message || '')))
    ) {
      const retryInsert = await client.from('watch_parties').insert(baseInsert);
      partyErr = retryInsert.error;
    }

    if (partyErr) {
      return { ok: false, code: partyErr.code, error: partyErr.message || 'Failed to insert Watch Party.' };
    }

    const { error: memberErr } = await client.from('watch_party_members').insert({
      id: generateUuid(),
      party_id: room.id,
      user_id: hostUserUuid,
      participant_id: hostParticipant.id,
      profile_id: hostParticipant.profileId,
      guest_name: hostParticipant.isGuest ? hostParticipant.name : null,
      display_name: hostParticipant.name,
      avatar: hostParticipant.avatar || null,
      role: 'host',
      is_host: true,
      is_co_host: false,
      is_guest: hostParticipant.isGuest,
      status: 'connected',
      is_muted: hostParticipant.isMuted,
      is_camera_on: hostParticipant.isCameraOn,
      mic_allowed_by_host: true,
      camera_allowed_by_host: true,
      max_age_band: hostParticipant.maxAgeBand || null,
      rating_region: hostParticipant.ratingRegion || null,
      joined_at: hostParticipant.joinedAt,
      last_seen_at: new Date(hostParticipant.lastSeenAt).toISOString(),
      updated_at: room.updatedAt
    });

    if (memberErr) {
      await client.from('watch_parties').delete().eq('id', room.id);
      return {
        ok: false,
        code: memberErr.code,
        error: memberErr.message || 'Failed to insert host membership; room creation rolled back.'
      };
    }

    await client.from('watch_party_sessions').insert({
      id: sessionId,
      party_id: room.id,
      participant_id: hostParticipant.id,
      user_id: hostUserUuid,
      profile_id: hostParticipant.profileId,
      display_name: hostParticipant.name,
      is_guest: hostParticipant.isGuest,
      role: 'host',
      session_token_hash: sessionTokenHash,
      status: 'active',
      started_at: room.createdAt,
      last_seen_at: room.createdAt,
      expires_at: new Date(sessionExpiresAt).toISOString(),
      updated_at: room.updatedAt
    });

    if (systemMsg) {
      await this.appendMessage(room.id, systemMsg);
    }

    return { ok: true };
  }

  async updateRoomState(room: WatchPartyRoomInternal): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true };

    const hostUserUuid = isValidUuid(room.hostSupabaseUserId) ? room.hostSupabaseUserId : null;
    const baseUpdate = {
      title: room.content.title || room.partyName,
      party_name: room.partyName,
      description: room.description || '',
      host_id: hostUserUuid,
      host_participant_id: room.hostId,
      host_profile_id: room.hostProfileId,
      host_name: room.hostName,
      host_avatar: room.hostAvatar || null,
      host_is_guest: Boolean(room.hostIsGuest),
      media_id: String(room.content.tmdbId || room.content.id),
      media_type: room.content.type,
      is_private: room.privacy === 'private',
      status: room.status,
      max_participants: room.settings.maxParticipants,
      selected_server: room.selectedServer,
      effective_max_age_band: room.effectiveMaxAgeBand || null,
      content_snapshot: room.content,
      settings: room.settings,
      playback_state: room.playbackState,
      queue: room.settings.queue || [],
      activity_log: room.activityLog.slice(-50),
      started_at: room.startedAt || null,
      locked_at: room.lockedAt || null,
      ended_at: room.endedAt || null,
      expires_at: new Date(room.expiresAt).toISOString(),
      updated_at: room.updatedAt
    };

    let { error } = await client
      .from('watch_parties')
      .update({
        ...baseUpdate,
        last_activity_at: new Date(room.lastActivityAt).toISOString(),
        last_active_at: new Date(room.lastActiveAt || room.lastActivityAt).toISOString(),
        expired_at: room.expiredAt || null,
        expiration_reason: room.expirationReason || null
      })
      .eq('id', room.id);

    if (
      error &&
      (String(error.code || '') === '42703' ||
        String(error.code || '') === 'PGRST204' ||
        /last_activity_at|last_active_at|expired_at|expiration_reason/i.test(String(error.message || '')))
    ) {
      const retry = await client.from('watch_parties').update(baseUpdate).eq('id', room.id);
      error = retry.error;
    }

    if (error) {
      return { ok: false, code: error.code, error: error.message };
    }
    return { ok: true };
  }

  async upsertMember(roomId: string, participant: WatchPartyParticipantRecord): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true };

    const userUuid = isValidUuid(participant.supabaseUserId) ? participant.supabaseUserId : null;
    const nowIso = new Date().toISOString();

    const payload = {
      party_id: roomId,
      user_id: userUuid,
      participant_id: participant.id,
      profile_id: participant.profileId,
      guest_name: participant.isGuest ? participant.name : null,
      display_name: participant.name,
      avatar: participant.avatar || null,
      role: participant.role,
      is_host: participant.isHost,
      is_co_host: Boolean(participant.isCoHost),
      is_guest: participant.isGuest,
      status: participant.status,
      is_muted: participant.isMuted,
      is_camera_on: participant.isCameraOn,
      mic_allowed_by_host: participant.micAllowedByHost,
      camera_allowed_by_host: participant.cameraAllowedByHost,
      max_age_band: participant.maxAgeBand || null,
      rating_region: participant.ratingRegion || null,
      last_seen_at: new Date(participant.lastSeenAt || Date.now()).toISOString(),
      left_at: null,
      updated_at: nowIso
    };

    const existing = await client
      .from('watch_party_members')
      .select('id')
      .eq('party_id', roomId)
      .eq('participant_id', participant.id)
      .maybeSingle();

    if (existing.data?.id) {
      const { error } = await client
        .from('watch_party_members')
        .update(payload)
        .eq('id', existing.data.id);
      if (error) return { ok: false, code: error.code, error: error.message };
      return { ok: true };
    }

    const { error } = await client.from('watch_party_members').insert({
      id: generateUuid(),
      ...payload,
      joined_at: participant.joinedAt || nowIso
    });

    if (error) {
      return { ok: false, code: error.code, error: error.message };
    }
    return { ok: true };
  }

  async markMemberLeft(roomId: string, participantId: string, status = 'left'): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true };

    const nowIso = new Date().toISOString();
    const { error } = await client
      .from('watch_party_members')
      .update({
        status,
        left_at: nowIso,
        updated_at: nowIso
      })
      .eq('party_id', roomId)
      .eq('participant_id', participantId);

    if (error) return { ok: false, code: error.code, error: error.message };
    return { ok: true };
  }

  async upsertSession(params: {
    roomId: string;
    participant: WatchPartyParticipantRecord;
    sessionToken: string;
    expiresAt: number;
    socketId?: string | null;
    status?: 'active' | 'ended';
  }): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true };

    const userUuid = isValidUuid(params.participant.supabaseUserId) ? params.participant.supabaseUserId : null;
    const tokenHash = hashOpaqueToken(params.sessionToken);
    const nowIso = new Date().toISOString();

    const existing = await client
      .from('watch_party_sessions')
      .select('id')
      .eq('party_id', params.roomId)
      .eq('participant_id', params.participant.id)
      .eq('status', 'active')
      .maybeSingle();

    const record = {
      party_id: params.roomId,
      participant_id: params.participant.id,
      user_id: userUuid,
      profile_id: params.participant.profileId,
      display_name: params.participant.name,
      is_guest: params.participant.isGuest,
      role: params.participant.role,
      session_token_hash: tokenHash,
      socket_id: params.socketId ?? null,
      status: params.status || 'active',
      last_seen_at: nowIso,
      expires_at: new Date(params.expiresAt).toISOString(),
      updated_at: nowIso
    };

    if (existing.data?.id) {
      const { error } = await client
        .from('watch_party_sessions')
        .update(record)
        .eq('id', existing.data.id);
      if (error) return { ok: false, code: error.code, error: error.message };
      return { ok: true };
    }

    const { error } = await client.from('watch_party_sessions').insert({
      id: generateUuid(),
      ...record,
      started_at: nowIso
    });
    if (error) return { ok: false, code: error.code, error: error.message };
    return { ok: true };
  }

  async updateSessionSocket(
    roomId: string,
    participantId: string,
    socketId: string | null,
    status: 'active' | 'ended' = 'active'
  ): Promise<void> {
    const client = getSupabaseAdminClient();
    if (!client) return;

    const nowIso = new Date().toISOString();
    await client
      .from('watch_party_sessions')
      .update({
        socket_id: socketId,
        status,
        last_seen_at: nowIso,
        updated_at: nowIso,
        ...(status === 'ended' ? { ended_at: nowIso } : {})
      })
      .eq('party_id', roomId)
      .eq('participant_id', participantId)
      .eq('status', 'active');
  }

  async appendMessage(roomId: string, msg: WatchPartyChatMessage): Promise<PersistenceResult<WatchPartyChatMessage>> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true, data: msg };

    const msgId = isValidUuid(msg.id) ? msg.id : generateUuid();
    const senderUuid = isValidUuid(msg.senderSupabaseUserId) ? msg.senderSupabaseUserId : null;

    const { error } = await client.from('watch_party_messages').insert({
      id: msgId,
      party_id: roomId,
      sender_id: senderUuid,
      participant_id: msg.senderId,
      profile_id: msg.senderProfileId || msg.senderId,
      sender_name: msg.senderName,
      sender_avatar: msg.senderAvatar || null,
      is_host: Boolean(msg.isHost),
      is_co_host: Boolean(msg.isCoHost),
      is_guest: Boolean(msg.isGuest),
      message: msg.message.slice(0, 500),
      message_type: msg.messageType || (msg.senderId === 'system' ? 'system' : 'chat'),
      is_spoiler: Boolean(msg.isSpoiler),
      created_at: msg.createdAt || new Date().toISOString()
    });

    if (error) {
      return { ok: false, code: error.code, error: error.message || 'Failed to save message to database.' };
    }

    return {
      ok: true,
      data: {
        ...msg,
        id: msgId
      }
    };
  }

  async fetchMessages(roomId: string, limit = 100): Promise<PersistenceResult<WatchPartyChatMessage[]>> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true, data: [] };

    const { data, error } = await client
      .from('watch_party_messages')
      .select('*')
      .eq('party_id', roomId)
      .order('created_at', { ascending: false })
      .limit(Math.max(1, Math.min(200, limit)));

    if (error) {
      return { ok: false, code: error.code, error: error.message };
    }

    const mapped = (Array.isArray(data) ? data : []).reverse().map(mapDbMessageRow);
    return { ok: true, data: mapped };
  }

  async createBan(params: {
    roomId: string;
    targetParticipantId: string;
    targetSupabaseUserId?: string;
    targetProfileId?: string;
    targetName: string;
    bannedByParticipantId: string;
    bannedBySupabaseUserId?: string;
    reason?: string;
  }): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true };

    const { error } = await client.from('watch_party_bans').insert({
      id: generateUuid(),
      party_id: params.roomId,
      user_id: isValidUuid(params.targetSupabaseUserId) ? params.targetSupabaseUserId : null,
      participant_id: params.targetParticipantId,
      profile_id: params.targetProfileId || null,
      guest_name: params.targetName,
      banned_by: isValidUuid(params.bannedBySupabaseUserId) ? params.bannedBySupabaseUserId : null,
      banned_by_participant_id: params.bannedByParticipantId,
      reason: params.reason || 'Removed by host',
      is_active: true,
      created_at: new Date().toISOString()
    });

    if (error) return { ok: false, code: error.code, error: error.message };
    return { ok: true };
  }

  async createInvitation(params: {
    roomId: string;
    inviterParticipantId: string;
    inviterSupabaseUserId?: string;
    invitedEmail?: string;
    invitedProfileId?: string;
    role?: 'participant' | 'cohost';
    maxUses?: number;
    expiresInHours?: number;
  }): Promise<PersistenceResult<{ invitation: WatchPartyInvitationSummary; inviteToken: string }>> {
    const rawToken = generateInviteToken();
    const tokenHash = hashOpaqueToken(rawToken);
    const tokenPrefix = rawToken.slice(0, 10);
    const id = generateUuid();
    const now = Date.now();
    const hours = Math.max(1, Math.min(168, params.expiresInHours || 24));
    const expiresAt = new Date(now + hours * 3600_000).toISOString();
    const createdAt = new Date(now).toISOString();
    const maxUses = Math.max(0, Math.min(100, params.maxUses ?? 1));
    const role = params.role === 'cohost' ? 'cohost' : 'participant';

    const client = getSupabaseAdminClient();
    if (client) {
      const { error } = await client.from('watch_party_invitations').insert({
        id,
        party_id: params.roomId,
        invited_by: isValidUuid(params.inviterSupabaseUserId) ? params.inviterSupabaseUserId : null,
        inviter_participant_id: params.inviterParticipantId,
        invited_profile_id: params.invitedProfileId || null,
        invited_email: params.invitedEmail || null,
        invite_token: `${tokenPrefix}...`,
        invite_token_hash: tokenHash,
        invite_token_prefix: tokenPrefix,
        status: 'active',
        role,
        max_uses: maxUses,
        uses_count: 0,
        expires_at: expiresAt,
        created_at: createdAt,
        updated_at: createdAt
      });

      if (error) {
        return { ok: false, code: error.code, error: error.message || 'Failed to persist invitation.' };
      }
    }

    return {
      ok: true,
      data: {
        inviteToken: rawToken,
        invitation: {
          id,
          partyId: params.roomId,
          invitedEmail: params.invitedEmail || null,
          invitedProfileId: params.invitedProfileId || null,
          tokenPrefix,
          status: 'active',
          role,
          maxUses,
          usesCount: 0,
          expiresAt,
          createdAt
        }
      }
    };
  }

  async listInvitations(roomId: string): Promise<PersistenceResult<WatchPartyInvitationSummary[]>> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true, data: [] };

    const { data, error } = await client
      .from('watch_party_invitations')
      .select('id,party_id,invited_email,invited_profile_id,invite_token_prefix,status,role,max_uses,uses_count,expires_at,created_at')
      .eq('party_id', roomId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) return { ok: false, code: error.code, error: error.message };

    const mapped: WatchPartyInvitationSummary[] = (Array.isArray(data) ? data : []).map((row: any) => ({
      id: String(row.id),
      partyId: String(row.party_id),
      invitedEmail: row.invited_email || null,
      invitedProfileId: row.invited_profile_id || null,
      tokenPrefix: row.invite_token_prefix || 'wpi_...',
      status:
        row.status === 'active' && row.expires_at && Date.parse(row.expires_at) < Date.now()
          ? 'expired'
          : (row.status || 'active'),
      role: row.role === 'cohost' ? 'cohost' : 'participant',
      maxUses: Number(row.max_uses ?? 1),
      usesCount: Number(row.uses_count ?? 0),
      expiresAt: safeIso(row.expires_at),
      createdAt: safeIso(row.created_at)
    }));

    return { ok: true, data: mapped };
  }

  async validateAndConsumeInvitation(
    roomId: string,
    rawToken: string,
    acceptorSupabaseUserId?: string
  ): Promise<PersistenceResult<{ role: 'participant' | 'cohost'; invitationId: string }>> {
    const client = getSupabaseAdminClient();
    if (!client) {
      return { ok: false, error: 'Database persistence is required to verify Watch Party invitations.' };
    }

    const tokenHash = hashOpaqueToken(rawToken);
    const { data: invite, error } = await client
      .from('watch_party_invitations')
      .select('*')
      .eq('party_id', roomId)
      .eq('invite_token_hash', tokenHash)
      .maybeSingle();

    if (error) {
      return { ok: false, code: error.code, error: error.message };
    }
    if (!invite) {
      return { ok: false, error: 'Invalid Watch Party invitation token.' };
    }
    if (invite.status === 'revoked' || invite.revoked_at) {
      return { ok: false, error: 'This Watch Party invitation has been revoked.' };
    }
    if (invite.expires_at && Date.parse(invite.expires_at) < Date.now()) {
      return { ok: false, error: 'This Watch Party invitation has expired.' };
    }

    const maxUses = Number(invite.max_uses ?? 1);
    const usesCount = Number(invite.uses_count ?? 0);
    if (invite.status !== 'active' || (maxUses > 0 && usesCount >= maxUses)) {
      return { ok: false, error: 'This Watch Party invitation has reached its usage limit.' };
    }

    const nextUses = usesCount + 1;
    const nextStatus = maxUses > 0 && nextUses >= maxUses ? 'accepted' : 'active';
    const nowIso = new Date().toISOString();

    const { error: updateErr } = await client
      .from('watch_party_invitations')
      .update({
        uses_count: nextUses,
        status: nextStatus,
        accepted_by: isValidUuid(acceptorSupabaseUserId) ? acceptorSupabaseUserId : null,
        accepted_at: nowIso,
        updated_at: nowIso
      })
      .eq('id', invite.id);

    if (updateErr) {
      return { ok: false, code: updateErr.code, error: updateErr.message };
    }

    return {
      ok: true,
      data: {
        invitationId: String(invite.id),
        role: invite.role === 'cohost' ? 'cohost' : 'participant'
      }
    };
  }

  async revokeInvitation(roomId: string, invitationId: string): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: false, error: 'Database persistence unavailable.' };

    const nowIso = new Date().toISOString();
    const { error } = await client
      .from('watch_party_invitations')
      .update({
        status: 'revoked',
        revoked_at: nowIso,
        updated_at: nowIso
      })
      .eq('id', invitationId)
      .eq('party_id', roomId);

    if (error) return { ok: false, code: error.code, error: error.message };
    return { ok: true };
  }

  async createReport(params: {
    roomId: string;
    reportedParticipantId?: string;
    reportedSupabaseUserId?: string;
    reportedProfileId?: string;
    reportedName?: string;
    reportedMessageId?: string;
    reporterParticipantId: string;
    reporterSupabaseUserId?: string;
    reporterProfileId?: string;
    reporterName: string;
    reason: string;
    category?: string;
    details?: string;
  }): Promise<PersistenceResult<WatchPartyReportSummary>> {
    const id = generateUuid();
    const createdAt = new Date().toISOString();
    const category = params.category || 'behavior';

    const client = getSupabaseAdminClient();
    if (client) {
      const { error } = await client.from('watch_party_reports').insert({
        id,
        party_id: params.roomId,
        reported_user_id: isValidUuid(params.reportedSupabaseUserId) ? params.reportedSupabaseUserId : null,
        reported_participant_id: params.reportedParticipantId || null,
        reported_profile_id: params.reportedProfileId || null,
        reported_name: params.reportedName || null,
        reported_message_id: isValidUuid(params.reportedMessageId) ? params.reportedMessageId : null,
        reporter_id: isValidUuid(params.reporterSupabaseUserId) ? params.reporterSupabaseUserId : null,
        reporter_participant_id: params.reporterParticipantId,
        reporter_profile_id: params.reporterProfileId || null,
        reporter_name: params.reporterName,
        reason: params.reason,
        category,
        details: params.details || null,
        status: 'pending',
        created_at: createdAt,
        updated_at: createdAt
      });

      if (error) {
        return { ok: false, code: error.code, error: error.message || 'Failed to save moderation report.' };
      }
    }

    return {
      ok: true,
      data: {
        id,
        partyId: params.roomId,
        reportedParticipantId: params.reportedParticipantId || null,
        reportedName: params.reportedName || null,
        reporterParticipantId: params.reporterParticipantId,
        reporterName: params.reporterName,
        reason: params.reason,
        category,
        details: params.details || null,
        status: 'pending',
        createdAt
      }
    };
  }

  async listReports(roomId: string): Promise<PersistenceResult<WatchPartyReportSummary[]>> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true, data: [] };

    const { data, error } = await client
      .from('watch_party_reports')
      .select('id,party_id,reported_participant_id,reported_name,reporter_participant_id,reporter_name,reason,category,details,status,created_at')
      .eq('party_id', roomId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) return { ok: false, code: error.code, error: error.message };

    return {
      ok: true,
      data: (Array.isArray(data) ? data : []).map((row: any) => ({
        id: String(row.id),
        partyId: String(row.party_id),
        reportedParticipantId: row.reported_participant_id || null,
        reportedName: row.reported_name || null,
        reporterParticipantId: row.reporter_participant_id || null,
        reporterName: row.reporter_name || null,
        reason: String(row.reason || ''),
        category: String(row.category || 'behavior'),
        details: row.details || null,
        status: String(row.status || 'pending'),
        createdAt: safeIso(row.created_at)
      }))
    };
  }

  async loadRoomByCodeOrId(codeOrId: string): Promise<WatchPartyRoomInternal | null> {
    const client = getSupabaseAdminClient();
    if (!client) return null;

    const clean = codeOrId.trim();
    const isUuid = isValidUuid(clean);

    let partyRow: any = null;
    if (isUuid) {
      const res = await client.from('watch_parties').select('*').eq('id', clean).maybeSingle();
      if (res.data) partyRow = res.data;
    }
    if (!partyRow) {
      const upperCode = clean.toUpperCase();
      const res = await client
        .from('watch_parties')
        .select('*')
        .eq('room_code', upperCode)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (res.data) partyRow = res.data;
    }

    if (!partyRow) return null;
    if (
      partyRow.expires_at &&
      Date.parse(partyRow.expires_at) <= Date.now() &&
      partyRow.status !== 'EXPIRED' &&
      partyRow.status !== 'ENDED'
    ) {
      return null;
    }
    return this.hydrateRoomFromRow(partyRow);
  }

  async listActivePublicRooms(): Promise<WatchPartyRoomInternal[]> {
    const client = getSupabaseAdminClient();
    if (!client) return [];

    const { data, error } = await client
      .from('watch_parties')
      .select('*')
      .eq('is_private', false)
      .not('status', 'in', '("ENDED","CANCELLED","EXPIRED")')
      .order('updated_at', { ascending: false })
      .limit(40);

    if (error || !Array.isArray(data)) return [];
    const now = Date.now();
    const hydrated: WatchPartyRoomInternal[] = [];
    for (const row of data) {
      if (row.expires_at && Date.parse(row.expires_at) <= now) continue;
      const room = await this.hydrateRoomFromRow(row);
      if (room) hydrated.push(room);
    }
    return hydrated;
  }

  async listRoomsForAdminCleanup(limit = 300): Promise<WatchPartyRoomInternal[]> {
    const client = getSupabaseAdminClient();
    if (!client) return [];

    const { data, error } = await client
      .from('watch_parties')
      .select('*')
      .order('updated_at', { ascending: false })
      .limit(Math.max(10, Math.min(500, limit)));

    if (error || !Array.isArray(data)) return [];
    const hydrated: WatchPartyRoomInternal[] = [];
    for (const row of data) {
      const room = await this.hydrateRoomFromRow(row);
      if (room) hydrated.push(room);
    }
    return hydrated;
  }

  async markRoomExpiredAndCleanTemporaryData(params: {
    roomId: string;
    roomCode?: string;
    partyName?: string;
    hostSupabaseUserId?: string;
    status: 'EXPIRED' | 'ENDED';
    reason: string;
    endedAtIso: string;
    expiredAtIso: string;
    inactivityHours?: number;
  }): Promise<PersistenceResult> {
    const client = getSupabaseAdminClient();
    if (!client) return { ok: true };

    const updatePayload = {
      status: params.status,
      ended_at: params.endedAtIso,
      expired_at: params.expiredAtIso,
      expiration_reason: params.reason,
      updated_at: params.expiredAtIso
    };

    let { error: partyErr } = await client
      .from('watch_parties')
      .update(updatePayload)
      .eq('id', params.roomId);

    if (
      partyErr &&
      (String(partyErr.code || '') === '42703' ||
        String(partyErr.code || '') === 'PGRST204' ||
        /expired_at|expiration_reason|EXPIRED/i.test(String(partyErr.message || '')))
    ) {
      const fallbackStatus = /EXPIRED/i.test(String(partyErr.message || '')) ? 'ENDED' : params.status;
      const retry = await client
        .from('watch_parties')
        .update({
          status: fallbackStatus,
          ended_at: params.endedAtIso,
          updated_at: params.expiredAtIso
        })
        .eq('id', params.roomId);
      partyErr = retry.error;
    }

    if (partyErr) {
      return { ok: false, code: partyErr.code, error: partyErr.message };
    }

    // Clean ephemeral Watch Party resources only (sessions, memberships, transient invites & bans).
    // Permanent user accounts and social tables remain untouched.
    const [sessionsRes, membersRes, invitesRes, bansRes] = await Promise.all([
      client.from('watch_party_sessions').delete().eq('party_id', params.roomId),
      client
        .from('watch_party_members')
        .update({
          status: 'left',
          left_at: params.expiredAtIso,
          socket_id: null,
          updated_at: params.expiredAtIso
        })
        .eq('party_id', params.roomId)
        .is('left_at', null),
      client.from('watch_party_invitations').delete().eq('party_id', params.roomId),
      client.from('watch_party_bans').delete().eq('party_id', params.roomId)
    ]);

    const firstCleanupErr =
      sessionsRes.error || membersRes.error || invitesRes.error || bansRes.error;
    if (firstCleanupErr) {
      return { ok: false, code: firstCleanupErr.code, error: firstCleanupErr.message };
    }

    // Best-effort owner notification if the host is an authenticated social user (never blocks cleanup)
    if (params.hostSupabaseUserId && isValidUuid(params.hostSupabaseUserId)) {
      try {
        const profileRes = await client
          .from('social_profiles')
          .select('user_id')
          .eq('user_id', params.hostSupabaseUserId)
          .maybeSingle();

        if (profileRes.data?.user_id) {
          const roomLabel = params.partyName || params.roomCode || 'Watch Party';
          const summary =
            params.status === 'EXPIRED'
              ? `Your Watch Party "${roomLabel}" expired after ${params.inactivityHours ?? 24}h of inactivity.`
              : `Your Watch Party "${roomLabel}" was removed by an administrator.`;
          await client.from('social_notifications').insert({
            recipient_id: params.hostSupabaseUserId,
            type: 'moderation_update',
            target_type: 'release',
            target_id: params.roomId,
            summary: summary.slice(0, 280),
            dedup_key: `wp_${params.status.toLowerCase()}:${params.roomId}`
          });
        }
      } catch {
        // Non-blocking notification failure must never abort cleanup
      }
    }

    return { ok: true };
  }

  async insertCleanupLog(entry: WatchPartyCleanupLogEntry): Promise<void> {
    const client = getSupabaseAdminClient();
    if (!client) return;

    try {
      await client.from('watch_party_cleanup_logs').insert({
        id: isValidUuid(entry.id) ? entry.id : generateUuid(),
        run_id: entry.runId,
        trigger_source: entry.triggerSource,
        triggered_by_user_id:
          entry.triggeredByUserId && isValidUuid(entry.triggeredByUserId)
            ? entry.triggeredByUserId
            : null,
        triggered_by_email: entry.triggeredByEmail || null,
        party_id: entry.partyId || null,
        room_code: entry.roomCode || null,
        party_name: entry.partyName || null,
        action: entry.action,
        status: entry.status,
        reason: entry.reason || null,
        participants_at_check: Math.max(0, Math.floor(entry.participantsAtCheck || 0)),
        retry_count: Math.max(0, Math.floor(entry.retryCount || 0)),
        details: entry.details || {},
        created_at: entry.createdAt
      });
    } catch {
      // Fall back gracefully if cleanup logs table has not been migrated yet
    }
  }

  async listCleanupLogs(limit = 100): Promise<WatchPartyCleanupLogEntry[]> {
    const client = getSupabaseAdminClient();
    if (!client) return [];

    try {
      const { data, error } = await client
        .from('watch_party_cleanup_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(Math.max(1, Math.min(250, limit)));

      if (error || !Array.isArray(data)) return [];
      return data.map((row: any) => ({
        id: String(row.id),
        runId: String(row.run_id || ''),
        triggerSource: (row.trigger_source || 'scheduled') as WatchPartyCleanupLogEntry['triggerSource'],
        triggeredByUserId: row.triggered_by_user_id || null,
        triggeredByEmail: row.triggered_by_email || null,
        partyId: row.party_id || null,
        roomCode: row.room_code || null,
        partyName: row.party_name || null,
        action: (row.action || 'expired_inactive') as WatchPartyCleanupLogEntry['action'],
        status: (row.status || 'success') as WatchPartyCleanupLogEntry['status'],
        reason: row.reason || null,
        participantsAtCheck: Number(row.participants_at_check || 0),
        retryCount: Number(row.retry_count || 0),
        details: row.details && typeof row.details === 'object' ? row.details : undefined,
        createdAt: safeIso(row.created_at)
      }));
    } catch {
      return [];
    }
  }

  private async hydrateRoomFromRow(row: any): Promise<WatchPartyRoomInternal | null> {
    const client = getSupabaseAdminClient();
    if (!client || !row?.id) return null;

    const env = getEnvironment();
    const partyId = String(row.id);

    const [membersRes, messagesRes, bansRes] = await Promise.all([
      client
        .from('watch_party_members')
        .select('*')
        .eq('party_id', partyId)
        .is('left_at', null)
        .order('joined_at', { ascending: true }),
      client
        .from('watch_party_messages')
        .select('*')
        .eq('party_id', partyId)
        .order('created_at', { ascending: false })
        .limit(100),
      client
        .from('watch_party_bans')
        .select('participant_id,user_id,expires_at,is_active')
        .eq('party_id', partyId)
        .eq('is_active', true)
    ]);

    const mappedMembers: WatchPartyParticipantRecord[] = (Array.isArray(membersRes.data) ? membersRes.data : []).map(
      mapDbMemberRow
    );
    const waitingRoom = mappedMembers.filter((m) => m.status === 'waiting_approval');
    const participants = mappedMembers.filter((m) => m.status !== 'waiting_approval');

    const chat = (Array.isArray(messagesRes.data) ? messagesRes.data : []).reverse().map(mapDbMessageRow);

    const now = Date.now();
    const bannedIds: string[] = [];
    for (const b of Array.isArray(bansRes.data) ? bansRes.data : []) {
      if (b.expires_at && Date.parse(b.expires_at) <= now) continue;
      if (typeof b.participant_id === 'string' && b.participant_id) bannedIds.push(b.participant_id);
      if (typeof b.user_id === 'string' && b.user_id && !bannedIds.includes(b.user_id)) bannedIds.push(b.user_id);
    }

    const rawContent = row.content_snapshot && typeof row.content_snapshot === 'object' ? row.content_snapshot : {};
    const tmdbNum = Number(rawContent.tmdbId || row.media_id || 1);
    const content: WatchPartyContentSummary = {
      id: Number(rawContent.id) || tmdbNum,
      tmdbId: tmdbNum,
      type: (rawContent.type || row.media_type) === 'tv' ? 'tv' : 'movie',
      title: String(rawContent.title || row.title || row.party_name || 'Watch Party'),
      posterPath: rawContent.posterPath ?? null,
      backdropPath: rawContent.backdropPath ?? null,
      overview: rawContent.overview || '',
      releaseDate: rawContent.releaseDate || '',
      year: rawContent.year,
      rating: rawContent.rating,
      certification: rawContent.certification
    };

    const rawSelectedServer = typeof row.selected_server === 'string' ? row.selected_server.trim().toLowerCase() : '';
    const server: 'cinesrc' | 'vidzen' | 'moviesapi' =
      rawSelectedServer === 'cinesrc'
        ? 'cinesrc'
        : rawSelectedServer === 'moviesapi'
        ? 'moviesapi'
        : 'vidzen';
    const roomCode = String(row.room_code || partyId);
    const rawSettings = row.settings && typeof row.settings === 'object' ? row.settings : {};
    const rawPermissions = rawSettings.permissions && typeof rawSettings.permissions === 'object' ? rawSettings.permissions : {};
    const rawPlayback = row.playback_state && typeof row.playback_state === 'object' ? row.playback_state : {};

    const hostParticipantId =
      row.host_participant_id ||
      participants.find((p) => p.isHost)?.id ||
      (isValidUuid(row.host_id) ? row.host_id : 'host');

    const createdIso = safeIso(row.created_at, now);
    const updatedIso = safeIso(row.updated_at, now);
    const parsedLastActivity = row.last_activity_at ? Date.parse(row.last_activity_at) : NaN;
    const parsedLastActive = row.last_active_at ? Date.parse(row.last_active_at) : NaN;
    const lastActivityAt = Number.isFinite(parsedLastActivity)
      ? parsedLastActivity
      : Date.parse(updatedIso) || now;
    const lastActiveAt = Number.isFinite(parsedLastActive) ? parsedLastActive : lastActivityAt;
    const expiresAt = row.expires_at ? Date.parse(row.expires_at) : now + env.roomTtlMs;

    return {
      id: partyId,
      roomCode,
      partyName: String(row.party_name || row.title || 'Watch Party'),
      description: typeof row.description === 'string' ? row.description : '',
      hostId: hostParticipantId,
      hostSupabaseUserId: isValidUuid(row.host_id) ? row.host_id : undefined,
      hostProfileId: String(row.host_profile_id || hostParticipantId),
      hostName: String(row.host_name || 'ULTRA+ Host'),
      hostAvatar: typeof row.host_avatar === 'string' ? row.host_avatar : undefined,
      hostIsGuest: Boolean(row.host_is_guest ?? !isValidUuid(row.host_id)),
      content,
      privacy: row.is_private === false ? 'public' : 'private',
      status: (row.status || 'OPEN') as WatchPartyRoomInternal['status'],
      passwordHash: row.password_hash || null,
      effectiveMaxAgeBand: normalizeAgeBand(row.effective_max_age_band),
      scheduledTime: row.scheduled_time || null,
      startedAt: row.started_at || null,
      lockedAt: row.locked_at || null,
      endedAt: row.ended_at || null,
      expiredAt: row.expired_at ? safeIso(row.expired_at) : null,
      expirationReason: typeof row.expiration_reason === 'string' ? row.expiration_reason : null,
      settings: {
        allowLateJoin: rawSettings.allowLateJoin !== false,
        lockWhenStarted: Boolean(rawSettings.lockWhenStarted),
        voiceAvailable: rawSettings.voiceAvailable !== false,
        videoAvailable: rawSettings.videoAvailable !== false,
        chatAvailable: rawSettings.chatAvailable !== false,
        publicDiscovery: row.is_private === false,
        autoFullscreenOnJoin: Boolean(rawSettings.autoFullscreenOnJoin),
        customCode: roomCode,
        customLink: rawSettings.customLink || `/watch-party/${roomCode}`,
        defaultServer: server,
        permissions: {
          globalMicAllowed: rawPermissions.globalMicAllowed !== false,
          globalCameraAllowed: rawPermissions.globalCameraAllowed !== false,
          hostApprovalRequired: Boolean(rawPermissions.hostApprovalRequired),
          followersCanControlPlayback: Boolean(rawPermissions.followersCanControlPlayback)
        },
        maxParticipants: Number(row.max_participants || rawSettings.maxParticipants || env.maxRoomCapacity),
        hasPassword: Boolean(row.password_hash),
        effectiveMaxAgeBand: normalizeAgeBand(row.effective_max_age_band),
        queue: Array.isArray(row.queue) ? row.queue : Array.isArray(rawSettings.queue) ? rawSettings.queue : []
      },
      participants,
      waitingRoom,
      bannedIds,
      playbackState: {
        playing: Boolean(rawPlayback.playing),
        currentTime: Number(rawPlayback.currentTime || 0),
        duration: Number(rawPlayback.duration || 0),
        playbackRate: Number(rawPlayback.playbackRate || 1),
        seasonNumber: rawPlayback.seasonNumber,
        episodeNumber: rawPlayback.episodeNumber,
        updatedAt: Number(rawPlayback.updatedAt || now),
        serverUpdatedAt: Number(rawPlayback.serverUpdatedAt || now),
        updatedBy: String(rawPlayback.updatedBy || row.host_name || 'Host'),
        updatedById: String(rawPlayback.updatedById || hostParticipantId),
        revision: Number(rawPlayback.revision || 1),
        commandId: String(rawPlayback.commandId || generateEntityId('cmd')),
        providerId: server,
        selectedServer: server
      },
      chat,
      activityLog: Array.isArray(row.activity_log) ? row.activity_log : [],
      selectedServer: server,
      createdAt: createdIso,
      updatedAt: updatedIso,
      lastActivityAt,
      lastActiveAt,
      emptySince: participants.length === 0 ? lastActiveAt || now : null,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : now + env.roomTtlMs
    };
  }
}

export const supabaseWatchPartyRepository = new SupabaseWatchPartyRepository();
