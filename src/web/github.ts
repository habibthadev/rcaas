import { z } from 'zod';
import { getEnv } from '../env.js';
import { getLogger } from '../logger.js';

export const REPO = 'habibthadev/random-color-as-a-service';
export const REPO_URL = `https://github.com/${REPO}`;

const RepoResponse = z.object({ stargazers_count: z.number().int().nonnegative() });

const FRESH_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 1500;

/**
 * Star count lifecycle, kept in one place:
 *   empty    nothing cached; the first render waits up to TIMEOUT_MS for GitHub, then shows no count
 *   fresh    younger than an hour; served as is
 *   stale    older than an hour; served immediately while one background refresh runs
 * A failed fetch never clears a good value, so an outage cannot make the count vanish.
 */
let cached: { count: number; at: number } | undefined;
let inflight: Promise<void> | undefined;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

async function refresh(fetcher: Fetcher, now: () => number): Promise<void> {
  const token = getEnv().GITHUB_TOKEN;
  try {
    const res = await fetcher(`https://api.github.com/repos/${REPO}`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'random-color-as-a-service',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GitHub responded ${res.status}`);
    const parsed = RepoResponse.parse(await res.json());
    cached = { count: parsed.stargazers_count, at: now() };
  } catch (error) {
    getLogger().warn({ err: error }, 'could not refresh GitHub star count');
    // Back off for a minute instead of retrying on every render.
    if (cached) cached = { count: cached.count, at: now() - FRESH_MS + 60_000 };
  }
}

/** Call before rendering a page. Never throws. */
export async function warmStars(
  fetcher: Fetcher = fetch,
  now: () => number = Date.now,
): Promise<void> {
  if (getEnv().NODE_ENV === 'test' && fetcher === fetch) return;
  const age = cached ? now() - cached.at : Infinity;
  if (age < FRESH_MS) return;
  inflight ??= refresh(fetcher, now).finally(() => {
    inflight = undefined;
  });
  if (!cached) await inflight;
}

/** Synchronous read for the layout. Null until GitHub has answered once. */
export function cachedStars(): number | null {
  return cached?.count ?? null;
}

export function formatStars(count: number): string {
  if (count < 1000) return String(count);
  const k = count / 1000;
  return `${k >= 10 ? Math.round(k) : Math.round(k * 10) / 10}k`;
}

/** Test seam. */
export function resetStars(): void {
  cached = undefined;
  inflight = undefined;
}
