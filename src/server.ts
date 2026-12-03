import 'dotenv/config';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app.js';
import { getEnv } from './env.js';
import { getLogger } from './logger.js';
import { captureError, flushSentry } from './sentry.js';

const env = getEnv();
const log = getLogger();
const app = createApp();

// Static assets. On Vercel the CDN serves /public before the function ever runs.
// Compression is registered inside createApp() so it also wraps these responses.
const IMMUTABLE = 'public, max-age=31536000, immutable';
// Built files carry a content hash in their name, so they never change under the same URL.
app.use(
  '/assets/*',
  serveStatic({
    root: './public',
    onFound: (_path, c) => {
      c.header('Cache-Control', IMMUTABLE);
    },
  }),
);
app.use(
  '/fonts/*',
  serveStatic({
    root: './public',
    onFound: (_path, c) => {
      c.header('Cache-Control', IMMUTABLE);
    },
  }),
);
app.use(
  '/og.png',
  serveStatic({
    root: './public',
    onFound: (_path, c) => {
      c.header('Cache-Control', 'public, max-age=86400');
    },
  }),
);
app.use(
  '/favicon.svg',
  serveStatic({
    root: './public',
    onFound: (_path, c) => {
      c.header('Cache-Control', 'public, max-age=86400');
    },
  }),
);

const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  log.info(
    { port: info.port, rateLimiter: env.UPSTASH_REDIS_REST_URL ? 'upstash' : 'memory' },
    'listening',
  );
});

function shutdown(signal: string): void {
  log.info({ signal }, 'shutting down');
  server.close(() => {
    void flushSentry().then(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
// A swallowed rejection leaves the process in an unknown state. Log it, report it, and let the
// platform restart a clean instance rather than serving from a broken one.
process.on('unhandledRejection', (reason) => {
  log.fatal({ err: reason }, 'unhandled rejection');
  captureError(reason);
  shutdown('unhandledRejection');
});
process.on('uncaughtException', (error) => {
  log.fatal({ err: error }, 'uncaught exception');
  captureError(error);
  shutdown('uncaughtException');
});
