import { Server, Socket } from 'socket.io';
import { RoomService } from '../../services/roomService.js';
import { verifyRoomSessionToken } from '../../services/tokenService.js';
import { RoomRole } from '../../types/participant.js';

export interface SocketSessionData {
  directorySubscribed?: boolean;
  roomSessions: Map<string, { participantId: string; role: RoomRole }>;
}

export function registerRoomHandlers(io: Server, socket: Socket, roomService: RoomService): void {
  const data = socket.data as SocketSessionData;

  socket.on('directory:subscribe', async (_payload, ack) => {
    socket.join('directory:public');
    data.directorySubscribed = true;
    const rooms = await roomService.listPublicRooms();
    const summary = roomService.getPublicDirectorySummary(rooms);
    socket.emit('directory:public_rooms', rooms);
    socket.emit('directory:summary', summary);
    if (typeof ack === 'function') ack({ ok: true, data: rooms, summary });
  });

  socket.on('directory:unsubscribe', () => {
    socket.leave('directory:public');
    data.directorySubscribed = false;
  });

  socket.on('room:subscribe', async (payload: { roomId?: string; sessionToken?: string }, ack) => {
    const token = payload?.sessionToken;
    const verified = verifyRoomSessionToken(token);
    if (!verified) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Invalid or expired room session token.', code: 'UNAUTHORIZED' });
      return;
    }

    if (payload?.roomId && payload.roomId !== verified.roomId && payload.roomId !== verified.roomCode) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Token does not match requested room.', code: 'FORBIDDEN' });
      return;
    }

    const roomId = verified.roomId;
    const snapshot = await roomService.attachSocket(roomId, verified.participantId, socket.id);
    if (!snapshot) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Room not found or has ended.', code: 'NOT_FOUND' });
      return;
    }

    const inRoom = snapshot.participants.some((p) => p.id === verified.participantId);
    const inWaiting = snapshot.waitingRoom.some((p) => p.id === verified.participantId);

    if (!inRoom && !inWaiting) {
      if (typeof ack === 'function') ack({ ok: false, error: 'You are not a member of this room.', code: 'FORBIDDEN' });
      return;
    }

    data.roomSessions.set(roomId, {
      participantId: verified.participantId,
      role: verified.role
    });

    await socket.join(`room:${roomId}`);
    if (inWaiting) {
      await socket.join(`room:${roomId}:waiting:${verified.participantId}`);
    }

    socket.emit('room:snapshot', snapshot);
    io.to(`room:${roomId}`).emit('room:snapshot', snapshot);
    if (typeof ack === 'function') ack({ ok: true, data: snapshot });
  });

  socket.on('room:leave', async (payload: { roomId?: string }, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: true });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    data.roomSessions.delete(roomId);
    await socket.leave(`room:${roomId}`);

    const result = await roomService.leaveRoomExplicitly(roomId, session.participantId);
    io.to(`room:${roomId}`).emit('webrtc:peer_left', {
      roomId,
      participantId: session.participantId
    });

    if (result.room) {
      io.to(`room:${roomId}`).emit('room:snapshot', result.room);
    }
    if (result.hostChanged) {
      io.to(`room:${roomId}`).emit('room:host_changed', {
        roomId,
        newHostId: result.hostChanged.newHostId,
        newHostName: result.hostChanged.newHostName,
        previousHostId: result.hostChanged.previousHostId,
        reason: 'host_left'
      });
    }

    if (typeof ack === 'function') ack({ ok: true });
  });

  socket.on('disconnect', async () => {
    const entries = Array.from(data.roomSessions.entries());
    for (const [roomId, session] of entries) {
      const result = await roomService.handleSocketDisconnect(roomId, session.participantId, socket.id);
      if (result.room) {
        io.to(`room:${roomId}`).emit('room:snapshot', result.room);
      }
      io.to(`room:${roomId}`).emit('webrtc:peer_left', {
        roomId,
        participantId: session.participantId
      });
    }
    data.roomSessions.clear();
  });
}
