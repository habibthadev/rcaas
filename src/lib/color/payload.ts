import {
  channelsOf,
  cssString,
  CSS_FORMATS,
  toHex,
  toOklch3,
  type Channels,
  type CssFormat,
  type Format,
  type Srgb8,
} from './model.js';
import { cssKeywordFor, nearestNames, type NameMatch } from './names.js';
import { quipFor } from './quips.js';

export interface ColorPayload {
  hex: string;
  /** The color in the requested format. */
  value: string;
  format: Format;
  alpha: number;
  /** Nearest entry in a list of about 32,000 color names. */
  name: NameMatch;
  /** Set when the color is exactly a CSS named color, otherwise null. */
  cssName: string | null;
  /** Present when format=all. */
  formats?: Record<Format, string>;
  channels?: Channels;
  /** Present when quip=true. */
  quip?: string;
}

export interface PayloadOptions {
  format: Format | 'all';
  quip: boolean;
}

export function buildPayload(color: Srgb8, options: PayloadOptions): ColorPayload {
  const channels = channelsOf(color);
  const name = nearestNames(color, 1)[0];
  if (!name) throw new Error('color name index is empty');

  const strings = Object.fromEntries(CSS_FORMATS.map((f) => [f, cssString(color, channels, f)]));
  const css = (f: CssFormat): string => strings[f] ?? cssString(color, channels, f);
  const requested: Format = options.format === 'all' ? 'hex' : options.format;
  const value = requested === 'name' ? name.name : css(requested);

  return {
    hex: toHex(color),
    value,
    format: requested,
    alpha: color.a,
    name,
    cssName: cssKeywordFor(color),
    ...(options.format === 'all'
      ? {
          formats: {
            hex: css('hex'),
            rgb: css('rgb'),
            rgba: css('rgba'),
            hsl: css('hsl'),
            hsla: css('hsla'),
            hwb: css('hwb'),
            hsv: css('hsv'),
            lab: css('lab'),
            lch: css('lch'),
            oklab: css('oklab'),
            oklch: css('oklch'),
            cmyk: css('cmyk'),
            name: name.name,
          },
          channels,
        }
      : {}),
    ...(options.quip ? { quip: quipFor(toOklch3(color), toHex(color)) } : {}),
  };
}
