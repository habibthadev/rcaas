import { parse } from 'culori';
import { hexForName } from './names.js';
import { srgb8FromColor, type Srgb8 } from './model.js';

const BARE_HEX = /^[0-9a-f]{3,4}$|^[0-9a-f]{6}$|^[0-9a-f]{8}$/i;
const NUMBER = /-?\d*\.?\d+/g;

function numbers(input: string): number[] {
  return (input.match(NUMBER) ?? []).map(Number);
}

/** `cmyk(0% 47% 100% 0%)` and `hsv(24 100% 100%)`: formats culori does not parse. */
function parseExtra(input: string): Srgb8 | null {
  const cmyk = /^cmyk\(([^)]*)\)$/i.exec(input);
  if (cmyk?.[1] !== undefined) {
    const [c, m, y, k] = numbers(cmyk[1]);
    if (c === undefined || m === undefined || y === undefined || k === undefined) return null;
    const asPercent = cmyk[1].includes('%') || [c, m, y, k].some((n) => n > 1);
    const f = (n: number): number => Math.min(1, Math.max(0, asPercent ? n / 100 : n));
    const kk = f(k);
    return srgb8FromColor({
      mode: 'rgb',
      r: (1 - f(c)) * (1 - kk),
      g: (1 - f(m)) * (1 - kk),
      b: (1 - f(y)) * (1 - kk),
    });
  }
  const hsv = /^hsv\(([^)]*)\)$/i.exec(input);
  if (hsv?.[1] !== undefined) {
    const [h, s, v] = numbers(hsv[1]);
    if (h === undefined || s === undefined || v === undefined) return null;
    return srgb8FromColor({
      mode: 'hsv',
      h,
      s: Math.min(1, Math.max(0, s / 100)),
      v: Math.min(1, Math.max(0, v / 100)),
    });
  }
  return null;
}

/**
 * Postel's Law: be liberal in what you accept. `f80`, `#F80`, `ff8800`, `rgb(255 136 0)`,
 * `rgb(255, 136, 0)`, `hsl(...)`, `oklch(...)`, `cmyk(...)`, `darkorange` and `Casa del Mar` all work.
 */
export function parseColorInput(raw: string): Srgb8 | null {
  const input = raw.trim();
  if (input === '') return null;

  const hexInput = input.startsWith('#') ? input.slice(1) : input;
  if (BARE_HEX.test(hexInput)) {
    const parsed = parse(`#${hexInput}`);
    return parsed ? srgb8FromColor(parsed) : null;
  }

  const extra = parseExtra(input);
  if (extra) return extra;

  const parsed = parse(input);
  if (parsed) return srgb8FromColor(parsed);

  const named = hexForName(input);
  if (named) {
    const fromName = parse(named);
    return fromName ? srgb8FromColor(fromName) : null;
  }
  return null;
}
