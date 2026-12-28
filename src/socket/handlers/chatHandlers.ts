import { Server, Socket } from 'socket.io';
import { rateLimiter } from '../../services/rateLimitService.js';
import { RoomService } from '../../services/roomService.js';
import { WatchPartyChatReplyRef, WatchPartyCustomEmojiToken } from '../../types/room.js';
import { SocketSessionData } from './roomHandlers.js';

export function registerChatHandlers(io: Server, socket: Socket, roomService: RoomService): void {
  const data = socket.data as SocketSessionData;

  socket.on(
    'chat:send',
    async (
      payload: {
        roomId?: string;
        message?: string;
        isSpoiler?: boolean;
        replyTo?: Partial<WatchPartyChatReplyRef>;
        customEmojis?: Array<Partial<WatchPartyCustomEmojiToken>>;
      },
      ack
    ) => {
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
        Boolean(payload?.isSpoiler),
        {
          replyTo: payload?.replyTo,
          customEmojis: payload?.customEmojis
        }
      );

      if (!result.ok) {
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      io.to(`room:${roomId}`).emit('room:chat_message', result.message);
      if (typeof ack === 'function') ack({ ok: true, data: result.message });
    }
  );

  socket.on(
    'reaction:send',
    async (payload: { roomId?: string; emoji?: string; customEmojiUrl?: string }, ack) => {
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

      const result = await roomService.createReaction(
        roomId,
        session.participantId,
        payload?.emoji || '',
        payload?.customEmojiUrl
      );
      if (!result.ok) {
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      io.to(`room:${roomId}`).emit('room:reaction', result.reaction);
      if (typeof ack === 'function') ack({ ok: true, data: result.reaction });
    }
  );

  socket.on(
    'soundboard:play',
    async (
      payload: {
        roomId?: string;
        soundId?: string;
        soundboardId?: string;
        soundName?: string;
        audioUrl?: string;
        durationMs?: number;
      },
      ack
    ) => {
      const roomId = payload?.roomId;
      if (!roomId || !data.roomSessions.has(roomId)) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Join the room before playing sounds.' });
        return;
      }

      const session = data.roomSessions.get(roomId)!;
      const rate = rateLimiter.check(`sound:${roomId}:${session.participantId}`, 6, 10_000);
      if (!rate.allowed) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Playing sounds too quickly. Please wait a moment.' });
        return;
      }

      const result = await roomService.createSoundboardPlay(roomId, session.participantId, payload || {});
      if (!result.ok) {
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      io.to(`room:${roomId}`).emit('room:soundboard_play', result.event);
      if (typeof ack === 'function') ack({ ok: true, data: result.event });
    }
  );
}
