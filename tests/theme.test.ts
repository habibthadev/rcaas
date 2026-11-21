import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SYNTAX } from '../src/web/shiki-theme.js';

const css = readFileSync(new URL('../src/web/styles/base.css', import.meta.url), 'utf8');

describe('syntax palette', () => {
  it.each(Object.entries(SYNTAX))('--syn-%s in base.css matches the shiki theme', (name, hex) => {
    const match = new RegExp(`--syn-${name}:\\s*(#[0-9a-fA-F]{6});`).exec(css);
    expect(match?.[1]?.toLowerCase()).toBe(hex);
  });
});
