import { OpenAPIHono, createRoute, type z } from '@hono/zod-openapi';
import { AppError, errorBody, type ErrorDetail } from '../errors.js';
import {
  contrastReport,
  CONTRAST_LEVELS,
  randomContrastPair,
  wcagRatio,
} from '../lib/color/contrast.js';
import {
  buildGradient,
  buildPalette,
  paletteSize,
  randomOklch,
  randomAlpha,
  randomSrgb,
  type PaletteType,
} from '../lib/color/generate.js';
import { srgb8FromOklch, toHex, toOklch3, type Srgb8 } from '../lib/color/model.js';
import { nearestNames } from '../lib/color/names.js';
import { parseColorInput } from '../lib/color/parse.js';
import { buildPayload } from '../lib/color/payload.js';
import { createRng, type Rng } from '../lib/color/rng.js';
import {
  ColorQuery,
  ColorResponse,
  ColorsQuery,
  ColorsResponse,
  ContrastQuery,
  ContrastResponse,
  ConvertQuery,
  ConvertResponse,
  ErrorResponse,
  GradientQuery,
  GradientResponse,
  NamesQuery,
  NamesResponse,
  PaletteQuery,
  PaletteResponse,
  toConstraints,
} from '../schemas.js';
import type { AppEnv } from '../types.js';

/* ---------- helpers ---------- */

function autoSeed(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Seeded and conversion responses never change, so they can be cached. Random ones must not be. */
const CACHEABLE = 'public, max-age=3600, s-maxage=86400';
const UNCACHEABLE = 'no-store';

function parseOrThrow(input: string, param: string): Srgb8 {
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

function resolveAlpha(alpha: 'random' | number | undefined, rng: Rng): number {
  if (alpha === 'random') return randomAlpha(rng);
  return alpha ?? 1;
}

const errorResponses = {
  400: {
    description: 'A parameter failed validation, or a color could not be parsed.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  429: {
    description: 'Rate limit exceeded. See the Retry-After header.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
} as const;

const ok = <S extends z.ZodType>(schema: S, description: string) => ({
  200: { description, content: { 'application/json': { schema } } },
});

/* ---------- routes ---------- */

const colorRoute = createRoute({
  method: 'get',
  path: '/v1/color',
  tags: ['Colors'],
  summary: 'One random color',
  description:
    'Returns a random color in the format you ask for. Sampling happens in OKLCH and is mapped into sRGB, so results are vivid and evenly spread across hues. Add `seed` to make it repeatable.',
  request: { query: ColorQuery },
  responses: { ...ok(ColorResponse, 'A random color.'), ...errorResponses },
});

const colorsRoute = createRoute({
  method: 'get',
  path: '/v1/colors',
  tags: ['Colors'],
  summary: 'Many random colors',
  description:
    'Up to 100 colors in one request. With the same seed, the first color matches `/v1/color`.',
  request: { query: ColorsQuery },
  responses: { ...ok(ColorsResponse, 'A list of random colors.'), ...errorResponses },
});

const paletteRoute = createRoute({
  method: 'get',
  path: '/v1/palette',
  tags: ['Palettes'],
  summary: 'A palette from a harmony rule',
  description:
    'Complementary, split-complementary, triadic, tetradic, analogous, monochrome or fully random. Anchor it with `base`, or let the API pick one.',
  request: { query: PaletteQuery },
  responses: { ...ok(PaletteResponse, 'A palette and its anchor color.'), ...errorResponses },
});

const gradientRoute = createRoute({
  method: 'get',
  path: '/v1/gradient',
  tags: ['Gradients'],
  summary: 'A random gradient',
  description:
    'Linear, radial or conic, as ready-to-paste CSS plus the stops as full color objects.',
  request: { query: GradientQuery },
  responses: { ...ok(GradientResponse, 'A gradient.'), ...errorResponses },
});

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

/* ---------- app ---------- */

function issuesToDetails(
  issues: readonly { path: PropertyKey[]; message: string }[],
): ErrorDetail[] {
  return issues.map((i) => ({
    param: i.path.map(String).join('.') || 'query',
    message: i.message,
  }));
}

export const api = new OpenAPIHono<AppEnv>({
  defaultHook: (result, c) => {
    if (!result.success) {
      const details = issuesToDetails(result.error.issues);
      const first = details[0];
      const message = first
        ? `${first.param}: ${first.message}`
        : 'Query parameters did not validate.';
      return c.json(errorBody('invalid_query', message, c.get('requestId'), details), 400);
    }
    return undefined;
  },
});

api.openapi(colorRoute, (c) => {
  const q = c.req.valid('query');
  const seed = q.seed ?? autoSeed();
  const rng = createRng(seed);
  const base = randomSrgb(rng, toConstraints(q));
  const color: Srgb8 = { ...base, a: resolveAlpha(q.alpha, rng) };
  c.header('Cache-Control', q.seed === undefined ? UNCACHEABLE : CACHEABLE);
  return c.json(
    { data: buildPayload(color, { format: q.format, quip: q.quip }), meta: { seed } },
    200,
  );
});

api.openapi(colorsRoute, (c) => {
  const q = c.req.valid('query');
  const seed = q.seed ?? autoSeed();
  const rng = createRng(seed);
  const constraints = toConstraints(q);
  const data = Array.from({ length: q.count }, () => {
    const base = randomSrgb(rng, constraints);
    return buildPayload(
      { ...base, a: resolveAlpha(q.alpha, rng) },
      { format: q.format, quip: q.quip },
    );
  });
  c.header('Cache-Control', q.seed === undefined ? UNCACHEABLE : CACHEABLE);
  return c.json({ data, meta: { seed, count: data.length } }, 200);
});

api.openapi(paletteRoute, (c) => {
  const q = c.req.valid('query');
  const seed = q.seed ?? autoSeed();
  const rng = createRng(seed);
  const constraints = toConstraints(q);
  const type: PaletteType = q.type;
  const pinned = q.base !== undefined ? parseOrThrow(q.base, 'base') : undefined;
  const anchor = pinned ? toOklch3(pinned) : randomOklch(rng, constraints);
  const anchorColor = pinned ?? srgb8FromOklch(anchor);
  const size = paletteSize(type, q.count);

  let colors: Srgb8[];
  if (type === 'random' && pinned) {
    colors = [pinned, ...buildPalette('random', anchor, size - 1, rng, constraints)];
  } else {
    colors = buildPalette(type, anchor, size, rng, constraints);
  }

  const options = { format: q.format, quip: q.quip } as const;
  c.header('Cache-Control', q.seed === undefined && !pinned ? UNCACHEABLE : CACHEABLE);
  return c.json(
    {
      data: {
        type,
        base: buildPayload(anchorColor, options),
        colors: colors.map((color) => buildPayload(color, options)),
      },
      meta: { seed },
    },
    200,
  );
});

api.openapi(gradientRoute, (c) => {
  const q = c.req.valid('query');
  const seed = q.seed ?? autoSeed();
  const gradient = buildGradient(q.type, q.stops, q.angle, createRng(seed), toConstraints(q));
  const list = gradient.stops.map((s) => `${toHex(s.color)} ${s.position}%`).join(', ');
  const forms = {
    linear: {
      main: `linear-gradient(in oklch ${q.angle}deg, ${list})`,
      fallback: `linear-gradient(${q.angle}deg, ${list})`,
    },
    radial: {
      main: `radial-gradient(in oklch circle at center, ${list})`,
      fallback: `radial-gradient(circle at center, ${list})`,
    },
    conic: {
      main: `conic-gradient(in oklch from ${q.angle}deg at center, ${list})`,
      fallback: `conic-gradient(from ${q.angle}deg at center, ${list})`,
    },
  };
  const css = forms[q.type];

  c.header('Cache-Control', q.seed === undefined ? UNCACHEABLE : CACHEABLE);
  return c.json(
    {
      data: {
        type: gradient.type,
        angle: gradient.angle,
        css: css.main,
        cssFallback: css.fallback,
        stops: gradient.stops.map((s) => ({
          position: s.position,
          color: buildPayload(s.color, { format: q.format, quip: false }),
        })),
      },
      meta: { seed },
    },
    200,
  );
});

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
    let partner: Srgb8 | undefined;
    for (let i = 0; i < 300 && !partner; i++) {
      const candidate = randomSrgb(rng, {
        hueMin: 0,
        hueMax: 360,
        lightnessMin: 0.02,
        lightnessMax: 0.99,
        chromaMin: 0,
        chromaMax: 0.4,
      });
      if (wcagRatio(candidate, fixed) >= minRatio) partner = candidate;
    }
    // Some colors cannot reach every ratio against anything but black or white. Report the best effort honestly.
    const white: Srgb8 = { r: 255, g: 255, b: 255, a: 1 };
    const black: Srgb8 = { r: 0, g: 0, b: 0, a: 1 };
    partner ??= wcagRatio(white, fixed) >= wcagRatio(black, fixed) ? white : black;
    if (fg) [foreground, background, generated] = [fg, partner, 'background'];
    else [foreground, background, generated] = [partner, fixed, 'foreground'];
  } else {
    ({ foreground, background } = randomContrastPair(rng, minRatio));
    generated = 'both';
  }

  const report = contrastReport(foreground, background);
  const options = { format: q.format, quip: false } as const;
  c.header('Cache-Control', q.seed === undefined && generated !== 'none' ? UNCACHEABLE : CACHEABLE);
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

api.openapi(convertRoute, (c) => {
  const q = c.req.valid('query');
  c.header('Cache-Control', CACHEABLE);
  return c.json(
    { data: buildPayload(parseOrThrow(q.color, 'color'), { format: q.format, quip: q.quip }) },
    200,
  );
});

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
