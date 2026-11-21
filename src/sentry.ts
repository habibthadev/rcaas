import * as Sentry from '@sentry/node';
import type { Env } from './env.js';

let enabled = false;

export function initSentry(env: Env): void {
  if (!env.SENTRY_DSN || enabled) return;
  Sentry.init({ dsn: env.SENTRY_DSN, environment: env.NODE_ENV, tracesSampleRate: 0 });
  enabled = true;
}

export function captureError(
  error: unknown,
  context: { requestId?: string; method?: string; path?: string } = {},
): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    if (context.requestId) scope.setTag('requestId', context.requestId);
    scope.setContext('request', { method: context.method, path: context.path });
    Sentry.captureException(error);
  });
}

/** Sentry buffers events; flush before the process exits or the last error is lost. */
export function flushSentry(timeoutMs = 2000): Promise<boolean> {
  return enabled ? Sentry.flush(timeoutMs) : Promise.resolve(true);
}
