import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  buildGradient,
  buildPalette,
  paletteSize,
  randomOklch,
  randomSrgb,
  type PaletteType,
} from '../lib/color/generate.js';
import { srgb8FromOklch, toHex, toOklch3, type Srgb8 } from '../lib/color/model.js';
import { buildPayload } from '../lib/color/payload.js';
import { createRng } from '../lib/color/rng.js';
import {
  ColorQuery,
  ColorResponse,
  ColorsQuery,
  ColorsResponse,
  GradientQuery,
  GradientResponse,
  PaletteQuery,
  PaletteResponse,
  toConstraints,
} from '../schemas.js';
import type { AppEnv } from '../types.js';
import {
  autoSeed,
  CACHEABLE,
  errorResponses,
  ok,
  parseOrThrow,
  resolveAlpha,
  UNCACHEABLE,
} from './helpers.js';

/* ---------- route definitions ---------- */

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

/* ---------- handlers ---------- */

/** `/v1/color` and `/v1/colors`: plain random colors. */
function registerColorRoutes(api: OpenAPIHono<AppEnv>): void {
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
}

/** `/v1/palette`: colors arranged by a harmony rule around an anchor. */
function registerPaletteRoute(api: OpenAPIHono<AppEnv>): void {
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
}

/** `/v1/gradient`: CSS in both modern OKLCH and legacy sRGB form. */
function registerGradientRoute(api: OpenAPIHono<AppEnv>): void {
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
}

/** All generation routes: color, colors, palette, gradient. */
export function registerGenerationRoutes(api: OpenAPIHono<AppEnv>): void {
  registerColorRoutes(api);
  registerPaletteRoute(api);
  registerGradientRoute(api);
}
