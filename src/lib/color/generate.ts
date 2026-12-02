import { displayable } from 'culori';
import { clamp, lerp, srgb8FromOklch, type Oklch3, type Srgb8 } from './model.js';
import type { Rng } from './rng.js';

export interface Constraints {
  hueMin: number;
  hueMax: number;
  lightnessMin: number;
  lightnessMax: number;
  chromaMin: number;
  chromaMax: number;
}

/**
 * Defaults avoid near-black and near-white, where "random" colors are indistinguishable,
 * and sample chroma towards the vivid end so results look chosen rather than muddy.
 */
export const DEFAULT_CONSTRAINTS: Constraints = {
  hueMin: 0,
  hueMax: 360,
  lightnessMin: 0.25,
  lightnessMax: 0.93,
  chromaMin: 0.02,
  chromaMax: 0.4,
};

/** Largest OKLCH chroma that still fits inside sRGB at this lightness and hue. */
export function maxChroma(l: number, h: number): number {
  let lo = 0;
  let hi = 0.4;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (displayable({ mode: 'oklch', l, c: mid, h })) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** A hue range may wrap: hueMin=330, hueMax=30 means "reds through magentas". */
function pickHue(rng: Rng, min: number, max: number): number {
  const span = min <= max ? max - min : 360 - min + max;
  return (min + rng() * span) % 360;
}

export function randomOklch(rng: Rng, constraints: Constraints = DEFAULT_CONSTRAINTS): Oklch3 {
  const l = lerp(constraints.lightnessMin, constraints.lightnessMax, rng());
  const h = pickHue(rng, constraints.hueMin, constraints.hueMax);
  const ceiling = Math.min(constraints.chromaMax, maxChroma(l, h));
  const floor = Math.min(constraints.chromaMin, ceiling);
  const c = floor + (ceiling - floor) * Math.sqrt(rng());
  return { l, c, h };
}

export function randomSrgb(rng: Rng, constraints: Constraints = DEFAULT_CONSTRAINTS): Srgb8 {
  return srgb8FromOklch(randomOklch(rng, constraints));
}

export function randomAlpha(rng: Rng): number {
  return Math.round(lerp(0.2, 1, rng()) * 100) / 100;
}

export const PALETTE_TYPES = [
  'random',
  'analogous',
  'complementary',
  'split-complementary',
  'triadic',
  'tetradic',
  'monochrome',
] as const;
export type PaletteType = (typeof PALETTE_TYPES)[number];

const HARMONY_HUES: Record<
  'complementary' | 'split-complementary' | 'triadic' | 'tetradic',
  number[]
> = {
  complementary: [0, 180],
  'split-complementary': [0, 150, 210],
  triadic: [0, 120, 240],
  tetradic: [0, 90, 180, 270],
};

const LIGHTNESS_STEPS = [0, 0.06, -0.05, 0.03] as const;

/** Types with a fixed size ignore `count`. */
export function paletteSize(type: PaletteType, count: number): number {
  switch (type) {
    case 'complementary':
    case 'split-complementary':
    case 'triadic':
    case 'tetradic':
      return HARMONY_HUES[type].length;
    default:
      return count;
  }
}

export function buildPalette(
  type: PaletteType,
  base: Oklch3,
  count: number,
  rng: Rng,
  constraints: Constraints = DEFAULT_CONSTRAINTS,
): Srgb8[] {
  const wrap = (h: number): number => ((h % 360) + 360) % 360;
  const shade = (l: number, h: number, c: number): Srgb8 => {
    const lightness = clamp(l, 0.12, 0.97);
    return srgb8FromOklch({
      l: lightness,
      c: Math.min(c, maxChroma(lightness, h)),
      h,
    });
  };

  switch (type) {
    case 'random':
      return Array.from({ length: count }, () => randomSrgb(rng, constraints));
    case 'analogous': {
      const step = 28;
      return Array.from({ length: count }, (_, i) =>
        shade(base.l + (rng() - 0.5) * 0.12, wrap(base.h + (i - (count - 1) / 2) * step), base.c),
      );
    }
    case 'monochrome':
      return Array.from({ length: count }, (_, i) => {
        const l = count === 1 ? base.l : lerp(0.28, 0.94, i / (count - 1));
        const chromaScale = 1 - Math.abs(l - 0.62) * 0.9;
        return shade(l, base.h, base.c * chromaScale);
      });
    default:
      return HARMONY_HUES[type].map((offset, i) =>
        shade(
          base.l + (LIGHTNESS_STEPS[i % LIGHTNESS_STEPS.length] ?? 0),
          wrap(base.h + offset),
          base.c,
        ),
      );
  }
}

export const GRADIENT_TYPES = ['linear', 'radial', 'conic'] as const;
export type GradientType = (typeof GRADIENT_TYPES)[number];

export interface GradientStop {
  color: Srgb8;
  position: number;
}

export interface Gradient {
  type: GradientType;
  angle: number;
  stops: GradientStop[];
}

export function buildGradient(
  type: GradientType,
  stopCount: number,
  angle: number,
  rng: Rng,
  constraints: Constraints = DEFAULT_CONSTRAINTS,
): Gradient {
  const base = randomOklch(rng, constraints);
  const spread = lerp(25, 80, rng()) * (rng() < 0.5 ? -1 : 1);
  const stops = Array.from({ length: stopCount }, (_, i): GradientStop => {
    const t = stopCount === 1 ? 0 : i / (stopCount - 1);
    const l = clamp(base.l + (rng() - 0.5) * 0.18, 0.2, 0.95);
    const h = (((base.h + spread * i) % 360) + 360) % 360;
    const c = Math.min(base.c * lerp(0.9, 1.1, rng()), maxChroma(l, h));
    return { color: srgb8FromOklch({ l, c, h }), position: Math.round(t * 100) };
  });
  return { type, angle, stops };
}
