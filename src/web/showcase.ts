import { wcagRatio } from '../lib/color/contrast.js';
import { FORMATS, type Format } from '../lib/color/model.js';
import {
  ColorResponse,
  ColorsResponse,
  ContrastResponse,
  ConvertResponse,
  GradientResponse,
  PaletteResponse,
} from '../schemas.js';
import { HOME_REQUEST } from './snippets.js';
import { exampleResponse } from './docs-app.js';

/**
 * Everything shown on the homepage comes from the real handlers with fixed seeds, so the page is
 * deterministic and cacheable, and cannot drift from what the API actually returns.
 */

async function call<T>(url: string, parse: (json: unknown) => T): Promise<T> {
  const { status, json } = await exampleResponse(url);
  if (status !== 200) throw new Error(`showcase request ${url} returned ${status}`);
  return parse(json);
}

export interface Showcase {
  hero: {
    url: string;
    json: unknown;
    hex: string;
    name: string;
    value: string;
    tone: 'dark' | 'light';
  };
  formats: { format: Format; value: string }[];
  colors: string[];
  palettes: { type: string; hexes: string[] }[];
  gradients: { main: string; fallback: string }[];
  pairs: { fg: string; bg: string; ratio: number; level: string }[];
  convert: { input: string; rows: { label: string; value: string }[] };
  seed: { seed: string; hex: string };
  mosaic: string[];
}

export function toneFor(hex: string): 'dark' | 'light' {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  const c = { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  const white = wcagRatio(c, { r: 255, g: 255, b: 255, a: 1 });
  const black = wcagRatio(c, { r: 0, g: 0, b: 0, a: 1 });
  return black >= white ? 'light' : 'dark';
}

async function build(): Promise<Showcase> {
  const heroUrl = '/v1/color?format=oklch&seed=hello';
  const heroRes = await exampleResponse(heroUrl);
  const hero = ColorResponse.parse(heroRes.json).data;

  const [colors, triadic, analogous, mono, g1, g2, g3, pairA, pairB, convert, seedColor, mosaic] =
    await Promise.all([
      call('/v1/colors?count=5&seed=bento-colors', (j) => ColorsResponse.parse(j)),
      call('/v1/palette?type=triadic&base=%23ff8800', (j) => PaletteResponse.parse(j)),
      call('/v1/palette?type=analogous&count=5&base=%2300aa55&seed=a', (j) =>
        PaletteResponse.parse(j),
      ),
      call('/v1/palette?type=monochrome&count=6&base=%237a5cff', (j) => PaletteResponse.parse(j)),
      call('/v1/gradient?type=linear&stops=3&angle=120&seed=g1', (j) => GradientResponse.parse(j)),
      call('/v1/gradient?type=radial&stops=3&seed=g2', (j) => GradientResponse.parse(j)),
      call('/v1/gradient?type=linear&stops=3&angle=300&seed=g3', (j) => GradientResponse.parse(j)),
      call('/v1/contrast?level=AA&seed=pair-a', (j) => ContrastResponse.parse(j)),
      call('/v1/contrast?level=AAA&seed=pair-b', (j) => ContrastResponse.parse(j)),
      call('/v1/convert?color=darkorange&format=all', (j) => ConvertResponse.parse(j)),
      call('/v1/color?seed=launch', (j) => ColorResponse.parse(j)),
      call(HOME_REQUEST, (j) => ColorsResponse.parse(j)),
    ]);

  const formats = FORMATS.map((format) => ({
    format,
    value: convert.data.formats?.[format] ?? '',
  }));

  const pair = (r: ReturnType<typeof ContrastResponse.parse>, level: string) => ({
    fg: r.data.foreground.hex,
    bg: r.data.background.hex,
    ratio: r.data.wcag.ratio,
    level,
  });
  const grad = (r: ReturnType<typeof GradientResponse.parse>) => ({
    main: r.data.css,
    fallback: r.data.cssFallback,
  });
  const f = convert.data.formats;

  return {
    hero: {
      url: heroUrl,
      json: heroRes.json,
      hex: hero.hex,
      name: hero.name.name,
      value: hero.value,
      tone: toneFor(hero.hex),
    },
    formats,
    colors: colors.data.map((c) => c.hex),
    palettes: [
      { type: 'triadic', hexes: triadic.data.colors.map((c) => c.hex) },
      { type: 'analogous', hexes: analogous.data.colors.map((c) => c.hex) },
      { type: 'monochrome', hexes: mono.data.colors.map((c) => c.hex) },
    ],
    gradients: [grad(g1), grad(g2), grad(g3)],
    pairs: [pair(pairA, 'AA'), pair(pairB, 'AAA')],
    convert: {
      input: 'darkorange',
      rows: [
        { label: 'hex', value: f?.hex ?? '' },
        { label: 'rgb', value: f?.rgb ?? '' },
        { label: 'hsl', value: f?.hsl ?? '' },
        { label: 'oklch', value: f?.oklch ?? '' },
        { label: 'name', value: f?.name ?? '' },
      ],
    },
    seed: { seed: 'launch', hex: seedColor.data.hex },
    mosaic: mosaic.data.map((c) => c.hex),
  };
}

let cached: Promise<Showcase> | undefined;

export function getShowcase(): Promise<Showcase> {
  cached ??= build().catch((error: unknown) => {
    cached = undefined;
    throw error;
  });
  return cached;
}
