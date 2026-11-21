import { clampChroma, converter, displayable, type Color } from 'culori';

const toRgb = converter('rgb');
const toHsl = converter('hsl');
const toHwb = converter('hwb');
const toLab = converter('lab');
const toLch = converter('lch');
const toOklab = converter('oklab');
const toOklch = converter('oklch');

export const CSS_FORMATS = [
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
] as const;
export type CssFormat = (typeof CSS_FORMATS)[number];

export const FORMATS = [...CSS_FORMATS, 'name'] as const;
export type Format = (typeof FORMATS)[number];

/** The one internal representation: quantized 8-bit sRGB plus alpha. Everything derives from it. */
export interface Srgb8 {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface Oklch3 {
  l: number;
  c: number;
  h: number;
}

export interface Channels {
  rgb: { r: number; g: number; b: number };
  hsl: { h: number; s: number; l: number };
  hwb: { h: number; w: number; b: number };
  hsv: { h: number; s: number; v: number };
  lab: { l: number; a: number; b: number };
  lch: { l: number; c: number; h: number };
  oklab: { l: number; a: number; b: number };
  oklch: { l: number; c: number; h: number };
  cmyk: { c: number; m: number; y: number; k: number };
}

const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));
const byte = (n: number): number => Math.round(clamp(n, 0, 1) * 255);

export function round(n: number, digits: number): number {
  const v = Number(n.toFixed(digits));
  return Object.is(v, -0) ? 0 : v;
}

/** Out-of-gamut input is mapped into sRGB by reducing OKLCH chroma, never by per-channel clipping. */
export function srgb8FromColor(color: Color): Srgb8 {
  const safe = displayable(color) ? color : clampChroma(color, 'oklch');
  const rgb = toRgb(safe);
  return {
    r: byte(rgb.r),
    g: byte(rgb.g),
    b: byte(rgb.b),
    a: round(clamp(rgb.alpha ?? 1, 0, 1), 3),
  };
}

export function srgb8FromOklch(color: Oklch3, alpha = 1): Srgb8 {
  return srgb8FromColor({ mode: 'oklch', l: color.l, c: color.c, h: color.h, alpha });
}

export function toOklch3(s: Srgb8): Oklch3 {
  const o = toOklch(culoriRgb(s));
  return { l: o.l, c: o.c, h: o.h ?? 0 };
}

export function culoriRgb(s: Srgb8): Color {
  return { mode: 'rgb', r: s.r / 255, g: s.g / 255, b: s.b / 255, alpha: s.a };
}

export function toHex(s: Srgb8): string {
  const part = (n: number): string => n.toString(16).padStart(2, '0');
  const base = `#${part(s.r)}${part(s.g)}${part(s.b)}`;
  return s.a < 1 ? `${base}${part(Math.round(s.a * 255))}` : base;
}

export function channelsOf(s: Srgb8): Channels {
  const rgb = culoriRgb(s);
  const hsl = toHsl(rgb);
  const hwb = toHwb(rgb);
  const lab = toLab(rgb);
  const lch = toLch(rgb);
  const oklab = toOklab(rgb);
  const oklch = toOklch(rgb);

  const r = s.r / 255;
  const g = s.g / 255;
  const b = s.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const k = 1 - max;
  const cmyk =
    max === 0
      ? { c: 0, m: 0, y: 0, k: 100 }
      : {
          c: round(((1 - r - k) / (1 - k)) * 100, 0),
          m: round(((1 - g - k) / (1 - k)) * 100, 0),
          y: round(((1 - b - k) / (1 - k)) * 100, 0),
          k: round(k * 100, 0),
        };

  return {
    rgb: { r: s.r, g: s.g, b: s.b },
    hsl: { h: round(hsl.h ?? 0, 0), s: round(hsl.s * 100, 0), l: round(hsl.l * 100, 0) },
    hwb: { h: round(hwb.h ?? 0, 0), w: round(hwb.w * 100, 0), b: round(hwb.b * 100, 0) },
    hsv: {
      h: round(hsl.h ?? 0, 0),
      s: round(max === 0 ? 0 : ((max - min) / max) * 100, 0),
      v: round(max * 100, 0),
    },
    lab: { l: round(lab.l, 1), a: round(lab.a, 1), b: round(lab.b, 1) },
    lch: { l: round(lch.l, 1), c: round(lch.c, 1), h: round(lch.h ?? 0, 1) },
    oklab: { l: round(oklab.l, 3), a: round(oklab.a, 3), b: round(oklab.b, 3) },
    oklch: { l: round(oklch.l, 3), c: round(oklch.c, 3), h: round(oklch.h ?? 0, 1) },
    cmyk,
  };
}

/**
 * Modern space-separated CSS Color 4 syntax everywhere, except rgba() and hsla(), which keep the
 * legacy comma form people expect from those names. cmyk() is not CSS; it is a naive conversion.
 */
export function cssString(s: Srgb8, channels: Channels, format: CssFormat): string {
  const alpha = s.a < 1 ? ` / ${round(s.a, 2)}` : '';
  const { rgb, hsl, hwb, hsv, lab, lch, oklab, oklch, cmyk } = channels;
  switch (format) {
    case 'hex':
      return toHex(s);
    case 'rgb':
      return `rgb(${rgb.r} ${rgb.g} ${rgb.b}${alpha})`;
    case 'rgba':
      return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${round(s.a, 2)})`;
    case 'hsl':
      return `hsl(${hsl.h} ${hsl.s}% ${hsl.l}%${alpha})`;
    case 'hsla':
      return `hsla(${hsl.h}, ${hsl.s}%, ${hsl.l}%, ${round(s.a, 2)})`;
    case 'hwb':
      return `hwb(${hwb.h} ${hwb.w}% ${hwb.b}%${alpha})`;
    case 'hsv':
      return `hsv(${hsv.h} ${hsv.s}% ${hsv.v}%${alpha})`;
    case 'lab':
      return `lab(${lab.l} ${lab.a} ${lab.b}${alpha})`;
    case 'lch':
      return `lch(${lch.l} ${lch.c} ${lch.h}${alpha})`;
    case 'oklab':
      return `oklab(${oklab.l} ${oklab.a} ${oklab.b}${alpha})`;
    case 'oklch':
      return `oklch(${oklch.l} ${oklch.c} ${oklch.h}${alpha})`;
    case 'cmyk':
      return `cmyk(${cmyk.c}% ${cmyk.m}% ${cmyk.y}% ${cmyk.k}%)`;
  }
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export { clamp };
