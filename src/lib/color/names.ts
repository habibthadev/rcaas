import { colornames } from 'color-name-list';
import { colorsNamed, converter } from 'culori';
import { culoriRgb, round, toHex, type Srgb8 } from './model.js';

const toOklab = converter('oklab');
const CSS_NAMED = new Map<string, number>(Object.entries(colorsNamed));

interface NameIndex {
  entries: readonly { name: string; hex: string }[];
  /** Flat [l, a, b, l, a, b, ...] so the nearest-name scan allocates nothing per entry. */
  oklab: Float32Array;
  byLowerName: Map<string, string>;
}

let index: NameIndex | undefined;

function getIndex(): NameIndex {
  if (index) return index;
  const oklab = new Float32Array(colornames.length * 3);
  const byLowerName = new Map<string, string>();
  colornames.forEach((entry, i) => {
    const lab = toOklab(entry.hex);
    if (!lab) throw new Error(`color-name-list entry has an invalid hex: ${entry.name}`);
    oklab[i * 3] = lab.l;
    oklab[i * 3 + 1] = lab.a;
    oklab[i * 3 + 2] = lab.b;
    byLowerName.set(entry.name.toLowerCase(), entry.hex);
  });
  index = { entries: colornames, oklab, byLowerName };
  return index;
}

export interface NameMatch {
  name: string;
  hex: string;
  exact: boolean;
  /** Euclidean distance in OKLab, times 100. Below roughly 2 is hard to tell apart by eye. */
  distance: number;
}

export function nearestNames(color: Srgb8, limit = 1): NameMatch[] {
  const { entries, oklab } = getIndex();
  const target = toOklab(culoriRgb({ ...color, a: 1 }));
  const best: { i: number; d: number }[] = [];

  for (let i = 0; i < entries.length; i++) {
    const dl = (oklab[i * 3] ?? 0) - target.l;
    const da = (oklab[i * 3 + 1] ?? 0) - target.a;
    const db = (oklab[i * 3 + 2] ?? 0) - target.b;
    const d = dl * dl + da * da + db * db;
    const worst = best[best.length - 1];
    if (best.length === limit && worst !== undefined && d >= worst.d) continue;
    let at = best.length;
    while (at > 0 && (best[at - 1]?.d ?? 0) > d) at--;
    best.splice(at, 0, { i, d });
    if (best.length > limit) best.pop();
  }

  const opaqueHex = toHex({ ...color, a: 1 });
  return best.flatMap(({ i, d }) => {
    const entry = entries[i];
    if (!entry) return [];
    return [
      {
        name: entry.name,
        hex: entry.hex.toLowerCase(),
        exact: entry.hex.toLowerCase() === opaqueHex,
        distance: round(Math.sqrt(d) * 100, 2),
      },
    ];
  });
}

/** Resolve a color by its human name: a CSS keyword or any of the ~32,000 listed names. */
export function hexForName(name: string): string | undefined {
  const key = name.trim().toLowerCase();
  const css = CSS_NAMED.get(key);
  if (css !== undefined) {
    const hex = (n: number): string => n.toString(16).padStart(2, '0');
    return `#${hex((css >> 16) & 255)}${hex((css >> 8) & 255)}${hex(css & 255)}`;
  }
  return getIndex().byLowerName.get(key);
}

let cssByHex: Map<string, string> | undefined;

/** The CSS keyword for an exact opaque match, e.g. "#ff8c00" gives "darkorange". */
export function cssKeywordFor(color: Srgb8): string | null {
  if (!cssByHex) {
    cssByHex = new Map();
    for (const [keyword, value] of CSS_NAMED) {
      const hex = `#${value.toString(16).padStart(6, '0')}`;
      if (!cssByHex.has(hex)) cssByHex.set(hex, keyword);
    }
  }
  return cssByHex.get(toHex({ ...color, a: 1 })) ?? null;
}
