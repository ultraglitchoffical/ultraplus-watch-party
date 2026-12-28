import { Server, Socket } from 'socket.io';
import { rateLimiter } from '../../services/rateLimitService.js';
import { RoomService } from '../../services/roomService.js';
import { PlaybackCommandInput } from '../../types/events.js';
import { SocketSessionData } from './roomHandlers.js';

export function registerPlaybackHandlers(io: Server, socket: Socket, roomService: RoomService): void {
  const data = socket.data as SocketSessionData;

  socket.on('playback:command', async (payload: PlaybackCommandInput, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized room playback action.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const rate = rateLimiter.check(`playback:${roomId}:${session.participantId}`, 25, 10_000);
    if (!rate.allowed) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Playback command rate limit exceeded.' });
      return;
    }

    const validActions = new Set(['play', 'pause', 'seek', 'sync', 'heartbeat', 'buffer', 'episode_change']);
    if (!payload?.action || !validActions.has(payload.action)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Invalid playback command action.' });
      return;
    }

    const result = await roomService.processPlaybackCommand(roomId, session.participantId, payload);
    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    if (!result.deduplicated) {
      io.to(`room:${roomId}`).emit('room:playback_sync', result.event);
      if (payload.action === 'play' || payload.action === 'pause' || payload.action === 'episode_change') {
        io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
      }
    }

    if (typeof ack === 'function') ack({ ok: true, data: result.event });
  });

  socket.on(
    'queue:action',
    async (
      payload: {
        roomId: string;
        action: 'add' | 'vote' | 'remove' | 'play_next';
        queueItemId?: string;
        item?: any;
      },
      ack
    ) => {
      const roomId = payload?.roomId;
      if (!roomId || !data.roomSessions.has(roomId)) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized queue action.' });
        return;
      }

      const session = data.roomSessions.get(roomId)!;
      const result = await roomService.queueAction(roomId, session.participantId, payload.action, {
        queueItemId: payload.queueItemId,
        item: payload.item
      });

      if (!result.ok) {
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      io.to(`room:${roomId}`).emit('room:snapshot', result.snapshot);
      if (typeof ack === 'function') ack({ ok: true, data: result.snapshot });
    }
  );
}
