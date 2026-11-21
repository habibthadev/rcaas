import { describe, expect, it } from 'vitest';
import { apcaLc, wcagRatio } from '../src/lib/color/contrast.js';
import { cssString, channelsOf, srgb8FromColor, toHex } from '../src/lib/color/model.js';
import { parseColorInput } from '../src/lib/color/parse.js';
import { createRng } from '../src/lib/color/rng.js';

const white = { r: 255, g: 255, b: 255, a: 1 };
const black = { r: 0, g: 0, b: 0, a: 1 };

describe('rng', () => {
  it('repeats for a seed and differs across seeds', () => {
    const a = createRng('seed');
    const b = createRng('seed');
    const c = createRng('other');
    const seqA = [a(), a(), a()];
    expect(seqA).toEqual([b(), b(), b()]);
    expect(seqA).not.toEqual([c(), c(), c()]);
    expect(seqA.every((n) => n >= 0 && n < 1)).toBe(true);
  });
});

describe('contrast math', () => {
  it('matches the WCAG reference for black and white', () => {
    expect(wcagRatio(black, white)).toBeCloseTo(21, 5);
    expect(wcagRatio(white, white)).toBeCloseTo(1, 5);
  });
  it('matches APCA reference polarity and magnitude', () => {
    expect(apcaLc(black, white)).toBeGreaterThan(105);
    expect(apcaLc(white, black)).toBeLessThan(-105);
    expect(apcaLc(white, white)).toBe(0);
  });
});

describe('format output', () => {
  const orange = { r: 255, g: 136, b: 0, a: 1 };
  const channels = channelsOf(orange);
  it('writes modern CSS syntax, legacy for rgba and hsla', () => {
    expect(cssString(orange, channels, 'rgb')).toBe('rgb(255 136 0)');
    expect(cssString(orange, channels, 'rgba')).toBe('rgba(255, 136, 0, 1)');
    expect(cssString(orange, channels, 'hsl')).toBe('hsl(32 100% 50%)');
    expect(cssString(orange, channels, 'cmyk')).toBe('cmyk(0% 47% 100% 0%)');
    expect(cssString(orange, channels, 'oklch')).toMatch(
      /^oklch\(0\.\d{1,3} 0\.\d{1,3} \d+(\.\d)?\)$/,
    );
  });
  it('round-trips through its own parser', () => {
    for (const f of [
      'hex',
      'rgb',
      'rgba',
      'hsl',
      'hsla',
      'hwb',
      'hsv',
      'lab',
      'lch',
      'oklab',
      'oklch',
      'cmyk',
    ] as const) {
      const parsed = parseColorInput(cssString(orange, channels, f));
      expect(parsed, f).not.toBeNull();
      if (parsed) {
        const drift = Math.abs(parsed.r - 255) + Math.abs(parsed.g - 136) + Math.abs(parsed.b);
        expect(drift, f).toBeLessThanOrEqual(6);
      }
    }
  });
  it('quantizes before formatting so every format agrees with the hex', () => {
    const c = srgb8FromColor({ mode: 'rgb', r: 0.5, g: 0.25, b: 0.125 });
    expect(toHex(c)).toBe('#804020');
  });
});
