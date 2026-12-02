/* ---------- response ---------- */

import { z } from '@hono/zod-openapi';
import { FORMATS } from './lib/color/model.js';
import { GRADIENT_TYPES, PALETTE_TYPES } from './lib/color/generate.js';

const NameMatch = z
  .object({
    name: z.string().openapi({ example: 'Pumpkin Orange' }),
    hex: z.string().openapi({ example: '#ff8000' }),
    exact: z.boolean(),
    distance: z.number().openapi({
      description: 'OKLab distance times 100. Under about 2 is hard to see.',
      example: 0.84,
    }),
  })
  .openapi('NameMatch');

const channels = z
  .object({
    rgb: z.object({ r: z.number(), g: z.number(), b: z.number() }),
    hsl: z.object({ h: z.number(), s: z.number(), l: z.number() }),
    hwb: z.object({ h: z.number(), w: z.number(), b: z.number() }),
    hsv: z.object({ h: z.number(), s: z.number(), v: z.number() }),
    lab: z.object({ l: z.number(), a: z.number(), b: z.number() }),
    lch: z.object({ l: z.number(), c: z.number(), h: z.number() }),
    oklab: z.object({ l: z.number(), a: z.number(), b: z.number() }),
    oklch: z.object({ l: z.number(), c: z.number(), h: z.number() }),
    cmyk: z.object({ c: z.number(), m: z.number(), y: z.number(), k: z.number() }),
  })
  .openapi('Channels');

export const Color = z
  .object({
    hex: z.string().openapi({ example: '#ff8800' }),
    value: z.string().openapi({
      description: 'The color in the requested format.',
      example: 'oklch(0.745 0.178 59.6)',
    }),
    format: z.enum(FORMATS),
    alpha: z.number().openapi({ example: 1 }),
    name: NameMatch,
    cssName: z.string().nullable().openapi({
      description: 'Set only when the color is exactly a CSS named color.',
      example: null,
    }),
    formats: z
      .record(z.enum(FORMATS), z.string())
      .optional()
      .openapi({ description: 'Every format. Present when format=all.' }),
    channels: channels
      .optional()
      .openapi({ description: 'Raw channel numbers. Present when format=all.' }),
    quip: z.string().optional().openapi({
      description: 'Present when quip=true.',
      example: 'Confident enough to be a traffic hazard.',
    }),
  })
  .openapi('Color');

const Meta = z
  .object({
    seed: z.string().openapi({
      description: 'Pass this back as `seed` to replay the result.',
      example: '9f3a1c7e',
    }),
  })
  .openapi('Meta');

export const ColorResponse = z.object({ data: Color, meta: Meta });
export const ColorsResponse = z.object({
  data: z.array(Color),
  meta: Meta.extend({ count: z.number() }),
});
export const PaletteResponse = z.object({
  data: z.object({ type: z.enum(PALETTE_TYPES), base: Color, colors: z.array(Color) }),
  meta: Meta,
});
export const GradientResponse = z.object({
  data: z.object({
    type: z.enum(GRADIENT_TYPES),
    angle: z.number(),
    css: z.string().openapi({
      description: 'Interpolated in OKLCH, which keeps midpoints from going gray.',
      example: 'linear-gradient(in oklch 135deg, #ff7a59 0%, #c93fd1 50%, #3f5bd1 100%)',
    }),
    cssFallback: z
      .string()
      .openapi({ description: 'Same gradient in default sRGB interpolation for older browsers.' }),
    stops: z.array(z.object({ position: z.number(), color: Color })),
  }),
  meta: Meta,
});
export const ContrastResponse = z.object({
  data: z.object({
    foreground: Color,
    background: Color,
    generated: z
      .enum(['both', 'foreground', 'background', 'none'])
      .openapi({ description: 'Which side was generated. `none` means you supplied both.' }),
    wcag: z.object({
      ratio: z.number().openapi({ example: 7.2 }),
      aa: z.boolean(),
      aaLarge: z.boolean(),
      aaa: z.boolean(),
      aaaLarge: z.boolean(),
    }),
    apca: z.object({
      lc: z.number().openapi({
        description: 'APCA lightness contrast. Magnitude 60 or more is comfortable for body text.',
        example: 78.4,
      }),
    }),
  }),
  meta: Meta,
});
export const ConvertResponse = z.object({ data: Color });
export const NamesResponse = z.object({
  data: z.object({ input: Color, matches: z.array(NameMatch) }),
});

export const ErrorResponse = z
  .object({
    error: z.object({
      code: z.enum([
        'invalid_query',
        'invalid_color',
        'not_found',
        'rate_limited',
        'internal_error',
      ]),
      message: z.string().openapi({ example: '"banana-ish" is not a color we recognize.' }),
      details: z.array(z.object({ param: z.string(), message: z.string() })),
      requestId: z.string(),
    }),
  })
  .openapi('Error');
