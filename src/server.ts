import { getEnvironment } from './config/environment.js';
import { createWatchPartyServer } from './app.js';

async function main() {
  const env = getEnvironment();
  const server = await createWatchPartyServer();
  const boundPort = await server.start(env.port);

  console.log(
    `[ultra-watch-party-server] Listening on 0.0.0.0:${boundPort} (env=${env.nodeEnv}, storage=${server.roomStore.mode})`
  );

  let shuttingDown = false;
  const handleSignal = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[ultra-watch-party-server] Received ${signal}, shutting down cleanly...`);
    await server.shutdown();
    process.exit(0);
  };

  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));
}

main().catch((err) => {
  console.error('[ultra-watch-party-server] Fatal startup error:', err);
  process.exit(1);
});
