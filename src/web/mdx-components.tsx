import { raw } from 'hono/html';
import type { Child } from 'hono/jsx';
import { codeToHtml } from 'shiki';
import { toHex } from '../lib/color/model.js';
import { channelsOf, cssString, CSS_FORMATS } from '../lib/color/model.js';
import { nearestNames } from '../lib/color/names.js';
import { parseColorInput } from '../lib/color/parse.js';
import { exampleResponse } from './docs-app.js';
import { rcaasTheme } from './shiki-theme.js';

export function Callout(props: { type?: 'note' | 'warn'; children?: Child }) {
  return (
    <aside class={`callout callout--${props.type ?? 'note'}`}>
      <div class="callout__body">{props.children}</div>
    </aside>
  );
}

export function Endpoint(props: { path: string; method?: string }) {
  return (
    <span class="endpoint">
      <span class="method">{props.method ?? 'GET'}</span>
      <code>{props.path}</code>
    </span>
  );
}

export function Swatch(props: { hex: string }) {
  return (
    <span class="swatch-dot" style={`--swatch:${props.hex}`} role="img" aria-label={props.hex} />
  );
}

/** A real request against the real handlers. A non-200 fails the build unless the page expects it. */
export async function Example(props: { url: string; status?: number | string }) {
  const expected = Number(props.status ?? 200);
  const { status, json } = await exampleResponse(props.url);
  if (status !== expected) {
    throw new Error(`Docs example ${props.url} returned ${status}, expected ${expected}`);
  }
  const html = await codeToHtml(JSON.stringify(json, null, 2), { lang: 'json', theme: rcaasTheme });
  return (
    <figure class="example">
      <figcaption class="example__req">
        <span class="method">GET</span>
        <code>{props.url}</code>
        <span class={`status status--${status < 400 ? 'ok' : 'err'}`}>{status}</span>
      </figcaption>
      <div class="example__res">{raw(html)}</div>
    </figure>
  );
}

const FORMAT_NOTES: Record<(typeof CSS_FORMATS)[number], string> = {
  hex: '6 digits, or 8 when alpha is below 1',
  rgb: 'CSS Color 4 syntax, channels 0 to 255',
  rgba: 'Legacy comma syntax, always carries alpha',
  hsl: 'Hue in degrees, saturation and lightness in percent',
  hsla: 'Legacy comma syntax, always carries alpha',
  hwb: 'Hue, whiteness, blackness',
  hsv: 'Not CSS. Hue, saturation, value',
  lab: 'CIE Lab, D50',
  lch: 'CIE LCH, D50',
  oklab: 'Perceptually uniform Lab',
  oklch: 'Perceptually uniform LCH. Best for adjusting colors',
  cmyk: 'Not CSS. Naive conversion, integer percentages',
};

export interface FormatRow {
  format: string;
  value: string;
  note: string;
}

/** Computed by the engine at build time, so neither the table nor its markdown twin can drift from the API. */
export function formatRows(input: string): { hex: string; rows: FormatRow[] } {
  const color = parseColorInput(input);
  if (!color) throw new Error(`FormatTable: cannot parse ${input}`);
  const channels = channelsOf(color);
  const name = nearestNames(color, 1)[0];
  return {
    hex: toHex(color),
    rows: [
      ...CSS_FORMATS.map((f) => ({
        format: f,
        value: cssString(color, channels, f),
        note: FORMAT_NOTES[f],
      })),
      { format: 'name', value: name?.name ?? '', note: 'Nearest of about 32,000 names' },
    ],
  };
}

export function FormatTable(props: { color: string }) {
  const { hex, rows } = formatRows(props.color);
  return (
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>format</th>
            <th>{hex} as</th>
            <th>notes</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr>
              <td>
                <code>{r.format}</code>
              </td>
              <td>
                <code>{r.value}</code>
              </td>
              <td>{r.note}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const mdxComponents = { Callout, Endpoint, Swatch, Example, FormatTable };
