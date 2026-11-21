import { round, type Srgb8 } from './model.js';
import { DEFAULT_CONSTRAINTS, randomSrgb, type Constraints } from './generate.js';
import type { Rng } from './rng.js';

function channelLuminance(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function luminance(c: Srgb8): number {
  return (
    0.2126 * channelLuminance(c.r) + 0.7152 * channelLuminance(c.g) + 0.0722 * channelLuminance(c.b)
  );
}

/** WCAG 2.x contrast ratio, 1 to 21. */
export function wcagRatio(a: Srgb8, b: Srgb8): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** APCA-W3 0.0.98G lightness contrast (Lc). Polarity matters: text first, background second. */
export function apcaLc(text: Srgb8, background: Srgb8): number {
  const apcaY = (c: Srgb8): number => {
    const y =
      0.2126729 * (c.r / 255) ** 2.4 +
      0.7151522 * (c.g / 255) ** 2.4 +
      0.072175 * (c.b / 255) ** 2.4;
    return y < 0.022 ? y + (0.022 - y) ** 1.414 : y;
  };
  const yt = apcaY(text);
  const yb = apcaY(background);
  if (Math.abs(yb - yt) < 0.0005) return 0;
  if (yb > yt) {
    const sapc = (yb ** 0.56 - yt ** 0.57) * 1.14;
    return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
  }
  const sapc = (yb ** 0.65 - yt ** 0.62) * 1.14;
  return sapc > -0.1 ? 0 : (sapc + 0.027) * 100;
}

export interface ContrastReport {
  ratio: number;
  aa: boolean;
  aaLarge: boolean;
  aaa: boolean;
  aaaLarge: boolean;
  apca: number;
}

export function contrastReport(foreground: Srgb8, background: Srgb8): ContrastReport {
  const ratio = wcagRatio(foreground, background);
  return {
    ratio: round(ratio, 2),
    aa: ratio >= 4.5,
    aaLarge: ratio >= 3,
    aaa: ratio >= 7,
    aaaLarge: ratio >= 4.5,
    apca: round(apcaLc(foreground, background), 1),
  };
}

export const CONTRAST_LEVELS = { AA: 4.5, AAA: 7, 'AA-large': 3 } as const;
export type ContrastLevel = keyof typeof CONTRAST_LEVELS;

const WIDE: Constraints = { ...DEFAULT_CONSTRAINTS, lightnessMin: 0.05, lightnessMax: 0.98 };

/**
 * Bounded search for a random pair that meets `minRatio`. The fallback is black on white,
 * which reaches 21:1, so any minRatio the API accepts terminates with a valid pair.
 */
export function randomContrastPair(
  rng: Rng,
  minRatio: number,
): { foreground: Srgb8; background: Srgb8 } {
  for (let attempt = 0; attempt < 40; attempt++) {
    const background = randomSrgb(rng, WIDE);
    for (let tries = 0; tries < 8; tries++) {
      const foreground = randomSrgb(rng, WIDE);
      if (wcagRatio(foreground, background) >= minRatio) return { foreground, background };
    }
  }
  return {
    foreground: { r: 255, g: 255, b: 255, a: 1 },
    background: { r: 0, g: 0, b: 0, a: 1 },
  };
}
