import { Server, Socket } from 'socket.io';
import { RoomService } from '../../services/roomService.js';
import { WatchPartyRoomTheme, WatchPartySoundboardPermission } from '../../types/room.js';
import { SocketSessionData } from './roomHandlers.js';

export function registerModerationHandlers(io: Server, socket: Socket, roomService: RoomService): void {
  const data = socket.data as SocketSessionData;

  socket.on(
    'room:update_settings',
    async (
      payload: {
        roomId: string;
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
      },
      ack
    ) => {
      const roomId = payload?.roomId;
      if (!roomId || !data.roomSessions.has(roomId)) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized room action.' });
        return;
      }

      const session = data.roomSessions.get(roomId)!;
      const result = await roomService.updateRoomSettings(roomId, session.participantId, payload);
      if (!result.ok) {
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      io.to(`room:${roomId}`).emit('room:permissions_updated', result.snapshot.settings.permissions);
      io.to(`room:${roomId}`).emit('room:settings_updated', result.snapshot.settings);
      io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
      if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
    }
  );

  socket.on('room:admit', async (payload: { roomId: string; targetParticipantId: string }, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized action.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const result = await roomService.admitWaitingParticipant(
      roomId,
      session.participantId,
      payload.targetParticipantId
    );
    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    io.to(`room:${roomId}:waiting:${payload.targetParticipantId}`).emit('room:admitted', {
      roomId,
      snapshot: result.snapshot
    });
    io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
    if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
  });

  socket.on('room:reject', async (payload: { roomId: string; targetParticipantId: string }, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized action.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const result = await roomService.rejectWaitingParticipant(
      roomId,
      session.participantId,
      payload.targetParticipantId
    );
    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    io.to(`room:${roomId}:waiting:${payload.targetParticipantId}`).emit('room:rejected', {
      roomId,
      reason: 'The host declined your request to join this Watch Party.'
    });
    io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
    if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
  });

  socket.on('room:kick', async (payload: { roomId: string; targetParticipantId: string }, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized action.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const result = await roomService.kickParticipant(
      roomId,
      session.participantId,
      payload.targetParticipantId
    );
    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    if (result.targetSocketId) {
      io.to(result.targetSocketId).emit('room:participant_kicked', {
        roomId,
        participantId: payload.targetParticipantId,
        reason: 'Removed from Watch Party by host.'
      });
      const targetSock = io.sockets.sockets.get(result.targetSocketId);
      if (targetSock) {
        const targetData = targetSock.data as SocketSessionData;
        targetData.roomSessions.delete(roomId);
        await targetSock.leave(`room:${roomId}`);
      }
    }

    io.to(`room:${roomId}`).emit('webrtc:peer_left', {
      roomId,
      participantId: payload.targetParticipantId
    });
    io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
    if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
  });

  socket.on(
    'room:mute_participant',
    async (
      payload: { roomId: string; targetParticipantId: string; micAllowed: boolean; cameraAllowed?: boolean },
      ack
    ) => {
      const roomId = payload?.roomId;
      if (!roomId || !data.roomSessions.has(roomId)) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized action.' });
        return;
      }

      const session = data.roomSessions.get(roomId)!;
      const result = await roomService.muteParticipantByHost(
        roomId,
        session.participantId,
        payload.targetParticipantId,
        Boolean(payload.micAllowed),
        payload.cameraAllowed
      );
      if (!result.ok) {
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
      if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
    }
  );

  socket.on('room:transfer_host', async (payload: { roomId: string; targetParticipantId: string }, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized action.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const result = await roomService.transferHost(
      roomId,
      session.participantId,
      payload.targetParticipantId
    );
    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    io.to(`room:${roomId}`).emit('room:host_changed', {
      roomId,
      newHostId: payload.targetParticipantId,
      newHostName: result.newHostName,
      previousHostId: session.participantId,
      reason: 'transferred'
    });
    io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
    if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
  });

  socket.on('room:end', async (payload: { roomId: string }, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized action.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const result = await roomService.endRoom(roomId, session.participantId);
    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    io.to(`room:${roomId}`).emit('room:ended', {
      roomId,
      reason: 'The host ended this Watch Party.'
    });
    io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
    if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
  });
}
