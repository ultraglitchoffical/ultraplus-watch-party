import { Server, Socket } from 'socket.io';
import { rateLimiter } from '../../services/rateLimitService.js';
import { RoomService } from '../../services/roomService.js';
import { SocketSessionData } from './roomHandlers.js';

export function registerChatHandlers(io: Server, socket: Socket, roomService: RoomService): void {
  const data = socket.data as SocketSessionData;

  socket.on(
    'chat:send',
    async (payload: { roomId?: string; message?: string; isSpoiler?: boolean }, ack) => {
      const roomId = payload?.roomId;
      if (!roomId || !data.roomSessions.has(roomId)) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Join the room before sending messages.' });
        return;
      }

      const session = data.roomSessions.get(roomId)!;
      const rate = rateLimiter.check(`chat:${roomId}:${session.participantId}`, 12, 10_000);
      if (!rate.allowed) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Sending messages too quickly. Please wait a moment.' });
        return;
      }

      const result = await roomService.appendChatMessage(
        roomId,
        session.participantId,
        payload?.message || '',
        Boolean(payload?.isSpoiler)
      );

      if (!result.ok) {
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      io.to(`room:${roomId}`).emit('room:chat_message', result.message);
      if (typeof ack === 'function') ack({ ok: true, data: result.message });
    }
  );

  socket.on('reaction:send', async (payload: { roomId?: string; emoji?: string }, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized reaction.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const rate = rateLimiter.check(`react:${roomId}:${session.participantId}`, 15, 5_000);
    if (!rate.allowed) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Reaction cooldown active.' });
      return;
    }

    const result = await roomService.createReaction(roomId, session.participantId, payload?.emoji || '');
    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    io.to(`room:${roomId}`).emit('room:reaction', result.reaction);
    if (typeof ack === 'function') ack({ ok: true, data: result.reaction });
  });
}
