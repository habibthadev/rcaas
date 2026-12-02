import type { z } from '@hono/zod-openapi';
import { AppError, type ErrorDetail } from '../errors.js';
import { randomAlpha } from '../lib/color/generate.js';
import type { Srgb8 } from '../lib/color/model.js';
import { parseColorInput } from '../lib/color/parse.js';
import type { Rng } from '../lib/color/rng.js';
import { ErrorResponse } from '../schemas.js';

/* ---------- helpers shared by every route ---------- */

/** Fresh seed for an unseeded request, so every response can still be replayed. */
export function autoSeed(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Seeded and conversion responses never change, so they can be cached. Random ones must not be. */
export const CACHEABLE = 'public, max-age=3600, s-maxage=86400';
export const UNCACHEABLE = 'no-store';

/** Parse a user-supplied color or fail with a helpful 400. */
export function parseOrThrow(input: string, param: string): Srgb8 {
  const parsed = parseColorInput(input);
  if (parsed) return parsed;
  const shown = input.length > 60 ? `${input.slice(0, 60)}...` : input;
  throw new AppError(
    400,
    'invalid_color',
    `"${shown}" is not a color we recognize. Try #ff8800, rgb(255 136 0), oklch(0.74 0.18 64) or a name like darkorange.`,
    [{ param, message: 'unrecognized color' }],
  );
}

/** `alpha=random` draws a fresh alpha; anything else is used as given. */
export function resolveAlpha(alpha: 'random' | number | undefined, rng: Rng): number {
  if (alpha === 'random') return randomAlpha(rng);
  return alpha ?? 1;
}

/** The 400 and 429 responses every route can produce. */
export const errorResponses = {
  400: {
    description: 'A parameter failed validation, or a color could not be parsed.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  429: {
    description: 'Rate limit exceeded. See the Retry-After header.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
} as const;

/** The 200 response of a route, in OpenAPI form. */
export const ok = <S extends z.ZodType>(schema: S, description: string) => ({
  200: { description, content: { 'application/json': { schema } } },
});

/** Zod issues → the `details` array of an error body. */
export function issuesToDetails(
  issues: readonly { path: PropertyKey[]; message: string }[],
): ErrorDetail[] {
  return issues.map((i) => ({
    param: i.path.map(String).join('.') || 'query',
    message: i.message,
  }));
}
