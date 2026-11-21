import { z } from '@hono/zod-openapi';
import {
  DEFAULT_CONSTRAINTS,
  GRADIENT_TYPES,
  PALETTE_TYPES,
  type Constraints,
} from './lib/color/generate.js';
import { FORMATS } from './lib/color/model.js';

const FORMAT_VALUES = [...FORMATS, 'all'] as const;

const num = (min: number, max: number) => z.coerce.number().min(min).max(max);
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

/* ---------- request ---------- */

const format = z.enum(FORMAT_VALUES).default('hex').openapi({
  description:
    'Output format for `value`. `all` returns every format and the raw channel numbers. `name` returns the nearest of about 32,000 color names.',
  example: 'oklch',
});

const seed = z.string().min(1).max(128).optional().openapi({
  description:
    'Same seed, same colors, on every request. Every response also returns the seed it used, so any result can be replayed.',
  example: 'launch-day',
});

const alpha = z
  .union([z.literal('random'), num(0, 1)])
  .optional()
  .openapi({
    description:
      'Opacity from 0 to 1, or `random`. Defaults to 1. Shows up in rgba, hsla and 8-digit hex.',
    example: '0.8',
  });

const quip = flag.openapi({
  description:
    'Adds a one-line opinion about the color. Off by default so the schema stays strict.',
  example: 'false',
});

const filters = {
  hueMin: num(0, 360).optional().openapi({
    description:
      'OKLCH hue, 0 to 360. If hueMin is greater than hueMax the range wraps, so 330 to 30 means reds and magentas.',
    example: '200',
  }),
  hueMax: num(0, 360).optional().openapi({ description: 'OKLCH hue upper bound.', example: '260' }),
  lightnessMin: num(0, 1).optional().openapi({
    description: 'OKLCH lightness lower bound, 0 to 1. Default band is 0.25 to 0.93.',
    example: '0.4',
  }),
  lightnessMax: num(0, 1)
    .optional()
    .openapi({ description: 'OKLCH lightness upper bound.', example: '0.8' }),
  chromaMin: num(0, 0.4).optional().openapi({
    description: 'OKLCH chroma lower bound, 0 to 0.4. Near 0 is gray.',
    example: '0.05',
  }),
  chromaMax: num(0, 0.4).optional().openapi({
    description:
      'OKLCH chroma upper bound. Capped by what sRGB can display at that lightness and hue.',
    example: '0.3',
  }),
};

function validRanges(
  q: {
    lightnessMin?: number | undefined;
    lightnessMax?: number | undefined;
    chromaMin?: number | undefined;
    chromaMax?: number | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (
    q.lightnessMin !== undefined &&
    q.lightnessMax !== undefined &&
    q.lightnessMin > q.lightnessMax
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['lightnessMin'],
      message: 'lightnessMin must not exceed lightnessMax',
    });
  }
  if (q.chromaMin !== undefined && q.chromaMax !== undefined && q.chromaMin > q.chromaMax) {
    ctx.addIssue({
      code: 'custom',
      path: ['chromaMin'],
      message: 'chromaMin must not exceed chromaMax',
    });
  }
}

/** Anything the caller specifies replaces the default band on that side; the rest spans the full range. */
export function toConstraints(q: {
  hueMin?: number | undefined;
  hueMax?: number | undefined;
  lightnessMin?: number | undefined;
  lightnessMax?: number | undefined;
  chromaMin?: number | undefined;
  chromaMax?: number | undefined;
}): Constraints {
  const lightness = q.lightnessMin !== undefined || q.lightnessMax !== undefined;
  const chroma = q.chromaMin !== undefined || q.chromaMax !== undefined;
  return {
    hueMin: q.hueMin ?? 0,
    hueMax: q.hueMax ?? 360,
    lightnessMin: q.lightnessMin ?? (lightness ? 0 : DEFAULT_CONSTRAINTS.lightnessMin),
    lightnessMax: q.lightnessMax ?? (lightness ? 1 : DEFAULT_CONSTRAINTS.lightnessMax),
    chromaMin: q.chromaMin ?? (chroma ? 0 : DEFAULT_CONSTRAINTS.chromaMin),
    chromaMax: q.chromaMax ?? (chroma ? 0.4 : DEFAULT_CONSTRAINTS.chromaMax),
  };
}

export const ColorQuery = z
  .object({ format, alpha, seed, quip, ...filters })
  .superRefine(validRanges);

export const ColorsQuery = z
  .object({
    count: int(1, 100)
      .default(5)
      .openapi({ description: 'How many colors, 1 to 100.', example: '5' }),
    format,
    alpha,
    seed,
    quip,
    ...filters,
  })
  .superRefine(validRanges);

export const PaletteQuery = z
  .object({
    type: z.enum(PALETTE_TYPES).default('random').openapi({
      description:
        'Harmony rule. `complementary`, `split-complementary`, `triadic` and `tetradic` have a fixed size and ignore `count`.',
      example: 'triadic',
    }),
    count: int(2, 12).default(5).openapi({
      description: 'Palette size for `random`, `analogous` and `monochrome`.',
      example: '5',
    }),
    base: z.string().min(1).max(200).optional().openapi({
      description:
        'Anchor color in any format. Hex without the hash works. Omit it for a random anchor.',
      example: 'oklch(0.7 0.15 150)',
    }),
    format,
    seed,
    quip,
    ...filters,
  })
  .superRefine(validRanges);

export const GradientQuery = z
  .object({
    type: z
      .enum(GRADIENT_TYPES)
      .default('linear')
      .openapi({ description: 'Gradient shape.', example: 'linear' }),
    stops: int(2, 6)
      .default(3)
      .openapi({ description: 'Number of color stops, 2 to 6.', example: '3' }),
    angle: num(0, 360).default(135).openapi({
      description: 'Degrees. Direction for linear, starting angle for conic. Ignored by radial.',
      example: '135',
    }),
    format,
    seed,
    ...filters,
  })
  .superRefine(validRanges);

export const ContrastQuery = z.object({
  fg: z.string().min(1).max(200).optional().openapi({
    description:
      'Foreground color, any format. With `bg` it is a check. Alone it pins the foreground and finds a background.',
    example: '#141414',
  }),
  bg: z.string().min(1).max(200).optional().openapi({
    description:
      'Background color, any format. Alone it pins the background and finds a foreground.',
    example: 'white',
  }),
  level: z.enum(['AA', 'AAA', 'AA-large']).default('AA').openapi({
    description:
      'Minimum WCAG level to generate for: AA is 4.5:1, AAA is 7:1, AA-large is 3:1. Ignored when both colors are given.',
    example: 'AA',
  }),
  minRatio: num(1, 21)
    .optional()
    .openapi({ description: 'Exact minimum ratio, 1 to 21. Overrides `level`.', example: '4.5' }),
  format,
  seed,
});

export const ConvertQuery = z.object({
  color: z.string().min(1).max(200).openapi({
    description:
      'Any color: hex with or without #, rgb, hsl, hwb, hsv, lab, lch, oklab, oklch, cmyk, a CSS keyword, or a color name.',
    example: '#ff8800',
  }),
  format: z
    .enum(FORMAT_VALUES)
    .default('all')
    .openapi({ description: 'Output format. Defaults to `all`.', example: 'all' }),
  quip,
});

export const NamesQuery = z.object({
  color: z
    .string()
    .min(1)
    .max(200)
    .openapi({ description: 'Any color in any format.', example: '#ff8800' }),
  limit: int(1, 10)
    .default(5)
    .openapi({ description: 'How many nearest names to return.', example: '5' }),
});

/* ---------- response ---------- */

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
