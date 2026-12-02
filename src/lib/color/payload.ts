import {
  channelsOf,
  cssString,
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
  const name = nearestNames(color, 1)[0];
  if (!name) throw new Error('color name index is empty');

  const hex = toHex(color);

  // Everything below is lazy: a single-format request needs exactly one format
  // string, hex/name requests need no channel math at all (seven color-space
  // conversions), and only format=all pays for every format plus channels.
  let channels: Channels | undefined;
  const strings = new Map<CssFormat, string>();
  const css = (f: CssFormat): string => {
    const hit = strings.get(f);
    if (hit !== undefined) return hit;
    // cssString's hex branch is just toHex(s); skip the channel conversion.
    const value = f === 'hex' ? hex : cssString(color, (channels ??= channelsOf(color)), f);
    strings.set(f, value);
    return value;
  };

  const requested: Format = options.format === 'all' ? 'hex' : options.format;
  const value = requested === 'name' ? name.name : css(requested);

  return {
    hex,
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
          channels: (channels ??= channelsOf(color)),
        }
      : {}),
    ...(options.quip ? { quip: quipFor(toOklch3(color), hex) } : {}),
  };
}
