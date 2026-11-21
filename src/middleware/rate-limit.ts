import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { AppError } from '../errors.js';
import type { Env } from '../env.js';
import { captureError } from '../sentry.js';
import type { AppEnv } from '../types.js';

export interface LimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the window frees up. */
  resetAt: number;
}

export interface Limiter {
  check(key: string): Promise<LimitResult>;
}

/** Fixed window, per process. For development and tests only: it cannot span serverless instances. */
export function createMemoryLimiter(limit: number, windowMs = 60_000, now = Date.now): Limiter {
  const windows = new Map<string, { count: number; resetAt: number }>();
  return {
    check(key) {
      const t = now();
      if (windows.size > 10_000) {
        for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
      }
      let w = windows.get(key);
      if (!w || w.resetAt <= t) {
        w = { count: 0, resetAt: t + windowMs };
        windows.set(key, w);
      }
      w.count += 1;
      return Promise.resolve({
        success: w.count <= limit,
        limit,
        remaining: Math.max(0, limit - w.count),
        resetAt: w.resetAt,
      });
    },
  };
}

export function createUpstashLimiter(url: string, token: string, limit: number): Limiter {
  const ratelimit = new Ratelimit({
    redis: new Redis({ url, token }),
    limiter: Ratelimit.slidingWindow(limit, '1 m'),
    prefix: 'rcaas:rl',
    timeout: 800,
  });
  return {
    async check(key) {
      const r = await ratelimit.limit(key);
      // The library swallows its own timeout and reports success. That hides an outage from the
      // breaker and from our logs, so surface it as the failure it is.
      if (r.reason === 'timeout') throw new Error('Upstash rate limit check timed out');
      return { success: r.success, limit: r.limit, remaining: r.remaining, resetAt: r.reset };
    },
  };
}

/** Thrown instead of calling a backend the breaker already knows is down. */
export class LimiterOpenError extends Error {
  constructor() {
    super('rate limiter circuit is open');
    this.name = 'LimiterOpenError';
  }
}

export interface BreakerOptions {
  /** Consecutive failures before the circuit opens. */
  threshold?: number;
  /** How long to skip the backend entirely once open. */
  cooldownMs?: number;
  now?: () => number;
}

/**
 * closed    calls go through; failures are counted, any success resets the count
 * open      calls fail instantly with LimiterOpenError until the cooldown ends
 * half-open exactly one probe call goes through; success closes, failure reopens
 * Without this, every request during a Redis outage waits out the full timeout before failing open.
 */
export function withBreaker(inner: Limiter, options: BreakerOptions = {}): Limiter {
  const threshold = options.threshold ?? 3;
  const cooldownMs = options.cooldownMs ?? 10_000;
  const now = options.now ?? Date.now;
  let state: 'closed' | 'open' | 'half-open' = 'closed';
  let failures = 0;
  let reopenAt = 0;

  return {
    async check(key) {
      if (state === 'open' && now() >= reopenAt) state = 'half-open';
      else if (state === 'open' || state === 'half-open') {
        // open, or a probe is already in flight
        if (state === 'open' || reopenAt === Infinity) throw new LimiterOpenError();
      }
      const probing = state === 'half-open';
      if (probing) reopenAt = Infinity; // one probe at a time
      try {
        const result = await inner.check(key);
        state = 'closed';
        failures = 0;
        return result;
      } catch (error) {
        failures += 1;
        if (probing || failures >= threshold) {
          state = 'open';
          reopenAt = now() + cooldownMs;
        }
        throw error;
      }
    },
  };
}

export function createLimiter(env: Env): Limiter {
  if (env.UPSTASH_REDIS_REST_URL !== undefined && env.UPSTASH_REDIS_REST_TOKEN !== undefined) {
    return withBreaker(
      createUpstashLimiter(
        env.UPSTASH_REDIS_REST_URL,
        env.UPSTASH_REDIS_REST_TOKEN,
        env.RATE_LIMIT_PER_MINUTE,
      ),
    );
  }
  return createMemoryLimiter(env.RATE_LIMIT_PER_MINUTE);
}

/**
 * Behind a trusted proxy the first X-Forwarded-For entry is the client. Anywhere else that header is
 * attacker-controlled, so the socket address is the only honest answer.
 */
function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export function rateLimit(limiter: Limiter, trustProxy: boolean) {
  return createMiddleware<AppEnv>(async (c, next) => {
    let result: LimitResult;
    try {
      result = await limiter.check(clientIp(c, trustProxy));
    } catch (error) {
      // Fail open: a Redis outage should not take a color API offline. Real failures are logged and
      // reported; requests short-circuited by the open breaker are only counted at debug level.
      if (error instanceof LimiterOpenError) {
        c.get('log').debug('rate limiter circuit open, failing open');
      } else {
        c.get('log').error({ err: error }, 'rate limiter unavailable, failing open');
        captureError(error, {
          requestId: c.get('requestId'),
          method: c.req.method,
          path: new URL(c.req.url).pathname,
        });
      }
      await next();
      return;
    }

    const resetSeconds = Math.max(0, Math.ceil((result.resetAt - Date.now()) / 1000));
    c.header('RateLimit-Limit', String(result.limit));
    c.header('RateLimit-Remaining', String(result.remaining));
    c.header('RateLimit-Reset', String(resetSeconds));

    if (!result.success) {
      c.header('Retry-After', String(Math.max(1, resetSeconds)));
      throw new AppError(
        429,
        'rate_limited',
        `Slow down. That is ${result.limit} colors a minute. Try again in ${Math.max(1, resetSeconds)} seconds.`,
      );
    }
    await next();
  });
}
