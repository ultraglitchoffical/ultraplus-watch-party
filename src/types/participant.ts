import { UltraAgeBand } from './room.js';

export type RoomRole = 'host' | 'cohost' | 'participant';

export interface AuthenticatedMemberContext {
  userId: string;
  email?: string;
  name?: string;
  role?: string;
  emailVerified?: boolean;
  appMetadataRole?: string;
  appMetadataAdmin?: boolean;
}

export interface RoomSessionTokenPayload {
  v: 1;
  participantId: string;
  profileId: string;
  roomId: string;
  roomCode: string;
  role: RoomRole;
  isGuest: boolean;
  supabaseUserId?: string;
  iat: number;
  exp: number;
}

export interface CreateRoomInput {
  partyName?: string;
  description?: string;
  content: {
    id?: number;
    tmdbId: number;
    type: 'movie' | 'tv';
    title: string;
    posterPath?: string | null;
    backdropPath?: string | null;
    overview?: string;
    releaseDate?: string;
    year?: number;
    rating?: number;
    certification?: string;
  };
  host: {
    participantId?: string;
    profileId?: string;
    name: string;
    avatar?: string;
    isGuest?: boolean;
    maxAgeBand?: UltraAgeBand;
    ratingRegion?: string;
  };
  privacy?: 'public' | 'private';
  password?: string;
  server?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  hostApprovalRequired?: boolean;
  globalMicAllowed?: boolean;
  globalCameraAllowed?: boolean;
  followersCanControlPlayback?: boolean;
  lockWhenStarted?: boolean;
  autoFullscreenOnJoin?: boolean;
  maxParticipants?: number;
}

export interface JoinRoomInput {
  participantId?: string;
  profileId?: string;
  name: string;
  avatar?: string;
  isGuest?: boolean;
  password?: string;
  inviteToken?: string;
  maxAgeBand?: UltraAgeBand;
  ratingRegion?: string;
}
