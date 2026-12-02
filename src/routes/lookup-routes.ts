import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import { AppError } from '../errors.js';
import {
  contrastReport,
  CONTRAST_LEVELS,
  randomContrastPair,
  wcagRatio,
} from '../lib/color/contrast.js';
import { randomSrgb } from '../lib/color/generate.js';
import { type Srgb8 } from '../lib/color/model.js';
import { nearestNames } from '../lib/color/names.js';
import { buildPayload } from '../lib/color/payload.js';
import { createRng } from '../lib/color/rng.js';
import {
  ContrastQuery,
  ContrastResponse,
  ConvertQuery,
  ConvertResponse,
  NamesQuery,
  NamesResponse,
} from '../schemas.js';
import type { AppEnv } from '../types.js';
import { autoSeed, CACHEABLE, errorResponses, ok, parseOrThrow, UNCACHEABLE } from './helpers.js';

/* ---------- route definitions ---------- */

const contrastRoute = createRoute({
  method: 'get',
  path: '/v1/contrast',
  tags: ['Accessibility'],
  summary: 'Contrast pairs and checks',
  description:
    'Give `fg` and `bg` to check a pair. Give one to get a partner that meets the level. Give neither for a random accessible pair. Reports WCAG 2 ratio and APCA Lc.',
  request: { query: ContrastQuery },
  responses: {
    ...ok(ContrastResponse, 'A foreground and background with their contrast.'),
    ...errorResponses,
  },
});

const convertRoute = createRoute({
  method: 'get',
  path: '/v1/convert',
  tags: ['Conversion'],
  summary: 'Convert any color to any format',
  description:
    'Accepts hex with or without a hash, rgb, hsl, hwb, hsv, lab, lch, oklab, oklch, cmyk, CSS keywords and color names. Out-of-gamut input is mapped into sRGB by reducing chroma.',
  request: { query: ConvertQuery },
  responses: { ...ok(ConvertResponse, 'The color in every requested format.'), ...errorResponses },
});

const namesRoute = createRoute({
  method: 'get',
  path: '/v1/names',
  tags: ['Conversion'],
  summary: 'Nearest color names',
  description:
    'Looks up the closest names in a list of about 32,000, ranked by perceptual distance in OKLab.',
  request: { query: NamesQuery },
  responses: { ...ok(NamesResponse, 'The nearest names, closest first.'), ...errorResponses },
});

/* ---------- handlers ---------- */

/**
 * Find a partner color that reaches `minRatio` against `fixed`.
 * Some colors cannot reach every ratio against anything but black or white, so the best
 * effort is reported honestly rather than failing the request.
 */
function findPartner(fixed: Srgb8, minRatio: number, rng: ReturnType<typeof createRng>): Srgb8 {
  for (let i = 0; i < 300; i++) {
    const candidate = randomSrgb(rng, {
      hueMin: 0,
      hueMax: 360,
      lightnessMin: 0.02,
      lightnessMax: 0.99,
      chromaMin: 0,
      chromaMax: 0.4,
    });
    if (wcagRatio(candidate, fixed) >= minRatio) return candidate;
  }
  const white: Srgb8 = { r: 255, g: 255, b: 255, a: 1 };
  const black: Srgb8 = { r: 0, g: 0, b: 0, a: 1 };
  return wcagRatio(white, fixed) >= wcagRatio(black, fixed) ? white : black;
}

/** `/v1/contrast`: check a pair, or generate one that meets a level. */
function registerContrastRoute(api: OpenAPIHono<AppEnv>): void {
  api.openapi(contrastRoute, (c) => {
    const q = c.req.valid('query');
    const seed = q.seed ?? autoSeed();
    const rng = createRng(seed);
    const minRatio = q.minRatio ?? CONTRAST_LEVELS[q.level];
    const fg = q.fg !== undefined ? parseOrThrow(q.fg, 'fg') : undefined;
    const bg = q.bg !== undefined ? parseOrThrow(q.bg, 'bg') : undefined;

    let foreground: Srgb8;
    let background: Srgb8;
    let generated: 'both' | 'foreground' | 'background' | 'none';

    if (fg && bg) {
      [foreground, background, generated] = [fg, bg, 'none'];
    } else if (fg || bg) {
      const fixed = fg ?? bg;
      if (!fixed) throw new AppError(500, 'internal_error', 'unreachable');
      const partner = findPartner(fixed, minRatio, rng);
      if (fg) [foreground, background, generated] = [fg, partner, 'background'];
      else [foreground, background, generated] = [partner, fixed, 'foreground'];
    } else {
      ({ foreground, background } = randomContrastPair(rng, minRatio));
      generated = 'both';
    }

    const report = contrastReport(foreground, background);
    const options = { format: q.format, quip: false } as const;
    c.header(
      'Cache-Control',
      q.seed === undefined && generated !== 'none' ? UNCACHEABLE : CACHEABLE,
    );
    return c.json(
      {
        data: {
          foreground: buildPayload(foreground, options),
          background: buildPayload(background, options),
          generated,
          wcag: {
            ratio: report.ratio,
            aa: report.aa,
            aaLarge: report.aaLarge,
            aaa: report.aaa,
            aaaLarge: report.aaaLarge,
          },
          apca: { lc: report.apca },
        },
        meta: { seed },
      },
      200,
    );
  });
}

/** `/v1/convert`: one color, rewritten in every requested format. */
function registerConvertRoute(api: OpenAPIHono<AppEnv>): void {
  api.openapi(convertRoute, (c) => {
    const q = c.req.valid('query');
    c.header('Cache-Control', CACHEABLE);
    return c.json(
      { data: buildPayload(parseOrThrow(q.color, 'color'), { format: q.format, quip: q.quip }) },
      200,
    );
  });
}

/** `/v1/names`: nearest names for a color. */
function registerNamesRoute(api: OpenAPIHono<AppEnv>): void {
  api.openapi(namesRoute, (c) => {
    const q = c.req.valid('query');
    const color = parseOrThrow(q.color, 'color');
    c.header('Cache-Control', CACHEABLE);
    return c.json(
      {
        data: {
          input: buildPayload(color, { format: 'hex', quip: false }),
          matches: nearestNames(color, q.limit),
        },
      },
      200,
    );
  });
}

/** Contrast, convert and names routes. */
export function registerLookupRoutes(api: OpenAPIHono<AppEnv>): void {
  registerContrastRoute(api);
  registerConvertRoute(api);
  registerNamesRoute(api);
}
