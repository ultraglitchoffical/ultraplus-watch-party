import {
  WatchPartyChatMessage,
  WatchPartyPermissions,
  WatchPartyPlaybackState,
  WatchPartyPublicSummary,
  WatchPartyRoomSnapshot,
  WatchPartySettings
} from './room.js';

export interface SocketAckResponse<T = undefined> {
  ok: boolean;
  error?: string;
  code?: string;
  data?: T;
}

export interface PlaybackCommandInput {
  roomId: string;
  action: 'play' | 'pause' | 'seek' | 'sync' | 'heartbeat' | 'buffer' | 'episode_change';
  time: number;
  duration?: number;
  playbackRate?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  bufferStatus?: 'buffering' | 'ready' | 'playing';
  commandId?: string;
}

export interface PlaybackSyncEventPayload {
  roomId: string;
  action: 'play' | 'pause' | 'seek' | 'sync' | 'heartbeat' | 'buffer' | 'episode_change';
  time: number;
  duration?: number;
  playbackRate: number;
  seasonNumber?: number;
  episodeNumber?: number;
  bufferStatus?: 'buffering' | 'ready' | 'playing';
  commandId: string;
  revision: number;
  senderId: string;
  senderName: string;
  sentAt: number;
  serverReceiptTime: number;
  playbackState: WatchPartyPlaybackState;
}

export interface QuickReactionBroadcast {
  id: string;
  roomId: string;
  emoji: string;
  customEmojiUrl?: string;
  participantId: string;
  participantName: string;
  timestamp: number;
}

export interface SoundboardPlayBroadcast {
  id: string;
  roomId: string;
  soundId: string;
  soundboardId: string;
  soundName: string;
  audioUrl: string;
  durationMs?: number;
  participantId: string;
  participantName: string;
  timestamp: number;
}

export interface WebRTCSignalPayload {
  roomId: string;
  targetParticipantId: string;
  fromParticipantId?: string;
  sdp?: unknown;
  candidate?: unknown;
}

export interface WebRTCMediaStatePayload {
  roomId: string;
  isMuted: boolean;
  isCameraOn: boolean;
  isScreenSharing?: boolean;
  isSpeaking?: boolean;
}

export interface ServerToClientEvents {
  'room:snapshot': (snapshot: WatchPartyRoomSnapshot) => void;
  'room:playback_sync': (payload: PlaybackSyncEventPayload) => void;
  'room:chat_message': (message: WatchPartyChatMessage) => void;
  'room:reaction': (reaction: QuickReactionBroadcast) => void;
  'room:soundboard_play': (payload: SoundboardPlayBroadcast) => void;
  'room:permissions_updated': (permissions: WatchPartyPermissions) => void;
  'room:settings_updated': (settings: WatchPartySettings) => void;
  'room:host_changed': (payload: {
    roomId: string;
    newHostId: string;
    newHostName: string;
    previousHostId?: string;
    reason: 'transferred' | 'host_disconnected_grace_expired' | 'host_left';
  }) => void;
  'room:participant_kicked': (payload: { roomId: string; participantId: string; reason?: string }) => void;
  'room:admitted': (payload: { roomId: string; snapshot: WatchPartyRoomSnapshot }) => void;
  'room:rejected': (payload: { roomId: string; reason: string }) => void;
  'room:ended': (payload: { roomId: string; reason: string }) => void;
  'directory:public_rooms': (rooms: WatchPartyPublicSummary[]) => void;
  'directory:summary': (summary: { totalRoomsOnline: number; totalPeopleWatching: number }) => void;
  'webrtc:offer': (payload: { roomId: string; fromParticipantId: string; targetParticipantId: string; sdp: unknown }) => void;
  'webrtc:answer': (payload: { roomId: string; fromParticipantId: string; targetParticipantId: string; sdp: unknown }) => void;
  'webrtc:ice': (payload: { roomId: string; fromParticipantId: string; targetParticipantId: string; candidate: unknown }) => void;
  'webrtc:media_state': (payload: {
    roomId: string;
    participantId: string;
    isMuted: boolean;
    isCameraOn: boolean;
    isScreenSharing: boolean;
    isSpeaking: boolean;
    micAllowedByHost: boolean;
    cameraAllowedByHost: boolean;
  }) => void;
  'webrtc:peer_left': (payload: { roomId: string; participantId: string }) => void;
}
