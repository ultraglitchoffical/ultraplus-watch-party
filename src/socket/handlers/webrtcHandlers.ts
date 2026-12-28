import { Server, Socket } from 'socket.io';
import { rateLimiter } from '../../services/rateLimitService.js';
import { RoomService } from '../../services/roomService.js';
import { WebRTCMediaStatePayload, WebRTCSignalPayload } from '../../types/events.js';
import { SocketSessionData } from './roomHandlers.js';

export function registerWebRTCHandlers(io: Server, socket: Socket, roomService: RoomService): void {
  const data = socket.data as SocketSessionData;

  const relayDirectedSignal = async (
    eventName: 'webrtc:offer' | 'webrtc:answer' | 'webrtc:ice',
    payload: WebRTCSignalPayload,
    ack?: (res: any) => void
  ) => {
    const roomId = payload?.roomId;
    const targetId = payload?.targetParticipantId;

    if (!roomId || !targetId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Invalid or unauthorized WebRTC signal room.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    if (targetId === session.participantId) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Cannot signal self.' });
      return;
    }

    const rate = rateLimiter.check(`rtc:${roomId}:${session.participantId}`, 120, 10_000);
    if (!rate.allowed) {
      if (typeof ack === 'function') ack({ ok: false, error: 'WebRTC signaling rate limit reached.' });
      return;
    }

    // Strict room-isolation verification: look up target participant's socket ONLY inside this room
    const socketMap = await roomService.getParticipantSocketIdsInRoom(roomId);
    const senderVerifiedInRoom = socketMap.has(session.participantId);
    const targetSocketId = socketMap.get(targetId);

    if (!senderVerifiedInRoom || !targetSocketId) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Target peer is not connected in this room.' });
      return;
    }

    if (eventName === 'webrtc:offer') {
      io.to(targetSocketId).emit('webrtc:offer', {
        roomId,
        fromParticipantId: session.participantId,
        targetParticipantId: targetId,
        sdp: payload.sdp
      });
    } else if (eventName === 'webrtc:answer') {
      io.to(targetSocketId).emit('webrtc:answer', {
        roomId,
        fromParticipantId: session.participantId,
        targetParticipantId: targetId,
        sdp: payload.sdp
      });
    } else {
      io.to(targetSocketId).emit('webrtc:ice', {
        roomId,
        fromParticipantId: session.participantId,
        targetParticipantId: targetId,
        candidate: payload.candidate
      });
    }

    if (typeof ack === 'function') ack({ ok: true });
  };

  socket.on('webrtc:offer', (payload: WebRTCSignalPayload, ack) =>
    relayDirectedSignal('webrtc:offer', payload, ack)
  );
  socket.on('webrtc:answer', (payload: WebRTCSignalPayload, ack) =>
    relayDirectedSignal('webrtc:answer', payload, ack)
  );
  socket.on('webrtc:ice', (payload: WebRTCSignalPayload, ack) =>
    relayDirectedSignal('webrtc:ice', payload, ack)
  );

  socket.on('webrtc:media_state', async (payload: WebRTCMediaStatePayload, ack) => {
    const roomId = payload?.roomId;
    if (!roomId || !data.roomSessions.has(roomId)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized room media update.' });
      return;
    }

    const session = data.roomSessions.get(roomId)!;
    const result = await roomService.updateMediaState(roomId, session.participantId, {
      isMuted: Boolean(payload.isMuted),
      isCameraOn: Boolean(payload.isCameraOn),
      isScreenSharing: Boolean(payload.isScreenSharing),
      isSpeaking: Boolean(payload.isSpeaking)
    });

    if (!result.ok) {
      if (typeof ack === 'function') ack({ ok: false, error: result.error });
      return;
    }

    io.to(`room:${roomId}`).emit('webrtc:media_state', result.payload);
    if (typeof ack === 'function') ack({ ok: true, data: result.payload });
  });
}
