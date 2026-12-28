import http from 'node:http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { getEnvironment, isOriginAllowed } from '../config/environment.js';
import { RoomService } from '../services/roomService.js';
import { registerRoomHandlers, SocketSessionData } from './handlers/roomHandlers.js';
import { registerPlaybackHandlers } from './handlers/playbackHandlers.js';
import { registerChatHandlers } from './handlers/chatHandlers.js';
import { registerWebRTCHandlers } from './handlers/webrtcHandlers.js';
import { registerModerationHandlers } from './handlers/moderationHandlers.js';

export interface SocketServerHandle {
  io: Server;
  redisEnabled: boolean;
  closeRedis: () => Promise<void>;
}

export async function createSocketServer(
  httpServer: http.Server,
  roomService: RoomService
): Promise<SocketServerHandle> {
  const env = getEnvironment();

  const io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (isOriginAllowed(origin, env)) {
          callback(null, true);
        } else {
          callback(new Error('Origin not allowed by Watch Party CORS policy'));
        }
      },
      credentials: true,
      methods: ['GET', 'POST']
    },
    transports: ['websocket', 'polling'],
    pingInterval: 20_000,
    pingTimeout: 25_000
  });

  let redisEnabled = false;
  let pubClient: Redis | null = null;
  let subClient: Redis | null = null;

  if (env.redisUrl) {
    try {
      pubClient = new Redis(env.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
      subClient = pubClient.duplicate();
      await Promise.all([pubClient.connect(), subClient.connect()]);
      io.adapter(createAdapter(pubClient, subClient));
      redisEnabled = true;
      console.log('[ultra-watch-party-server] Socket.IO Redis adapter enabled.');
    } catch (err) {
      console.warn('[ultra-watch-party-server] Failed to connect Redis adapter, falling back to single-instance adapter:', err);
      pubClient?.disconnect();
      subClient?.disconnect();
      pubClient = null;
      subClient = null;
    }
  }

  roomService.setEventListeners({
    onHostChanged: ({ roomId, newHostId, newHostName, previousHostId, reason, snapshot }) => {
      io.to(`room:${roomId}`).emit('room:host_changed', {
        roomId,
        newHostId,
        newHostName,
        previousHostId,
        reason
      });
      io.to(`room:${roomId}`).emit('room:snapshot', snapshot);
    },
    onRoomEnded: ({ roomId, reason }) => {
      io.to(`room:${roomId}`).emit('room:ended', { roomId, reason });
    },
    onPublicDirectoryChanged: async () => {
      const publicRooms = await roomService.listPublicRooms();
      const summary = roomService.getPublicDirectorySummary(publicRooms);
      io.to('directory:public').emit('directory:public_rooms', publicRooms);
      io.to('directory:public').emit('directory:summary', summary);
    }
  });

  io.on('connection', (socket) => {
    (socket.data as SocketSessionData) = {
      directorySubscribed: false,
      roomSessions: new Map()
    };

    registerRoomHandlers(io, socket, roomService);
    registerPlaybackHandlers(io, socket, roomService);
    registerChatHandlers(io, socket, roomService);
    registerWebRTCHandlers(io, socket, roomService);
    registerModerationHandlers(io, socket, roomService);
  });

  return {
    io,
    redisEnabled,
    closeRedis: async () => {
      await Promise.allSettled([
        pubClient ? pubClient.quit() : Promise.resolve(),
        subClient ? subClient.quit() : Promise.resolve()
      ]);
    }
  };
}
