import { createMiddleware } from 'hono/factory';
import { getLogger } from '../logger.js';
import type { AppEnv } from '../types.js';

const SAFE_ID = /^[\w-]{8,64}$/;

/** First in the chain: every later log line and error carries the request id. */
export const requestContext = createMiddleware<AppEnv>(async (c, next) => {
  const incoming = c.req.header('x-request-id');
  const requestId =
    incoming !== undefined && SAFE_ID.test(incoming) ? incoming : crypto.randomUUID();
  const log = getLogger().child({ requestId });
  c.set('requestId', requestId);
  c.set('log', log);
  c.header('x-request-id', requestId);

  const start = performance.now();
  await next();
  log.info(
    {
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      status: c.res.status,
      ms: Math.round(performance.now() - start),
    },
    'request',
  );
});
