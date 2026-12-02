/** Tiny JSON pretty-printer that emits highlighted HTML. Shared by the server and the browser bundle. */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

export function escapeHtml(text: string): string {
  // One pass over the string instead of four full scans; each char is replaced
  // once, so '&' is never double-escaped.
  return text.replace(/[&<>"]/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;
const punct = (s: string): string => `<span class="j-punct">${s}</span>`;

export function jsonToHtml(value: unknown, depth = 0): string {
  const pad = '  '.repeat(depth);
  const padIn = '  '.repeat(depth + 1);
  if (value === null) return '<span class="j-lit">null</span>';
  if (typeof value === 'string') {
    const swatch = HEX.test(value) ? `<i class="j-sw" style="--c:${value}"></i>` : '';
    return `${swatch}<span class="j-str">${escapeHtml(JSON.stringify(value))}</span>`;
  }
  if (typeof value === 'number') return `<span class="j-num">${value}</span>`;
  if (typeof value === 'boolean') return `<span class="j-lit">${value}</span>`;
  if (Array.isArray(value)) {
    if (value.length === 0) return punct('[]');
    const items = value.map((v: unknown) => padIn + jsonToHtml(v, depth + 1));
    return `${punct('[')}\n${items.join(`${punct(',')}\n`)}\n${pad}${punct(']')}`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return punct('{}');
    const lines = entries.map(
      ([k, v]) =>
        `${padIn}<span class="j-key">${escapeHtml(JSON.stringify(k))}</span>${punct(':')} ${jsonToHtml(v, depth + 1)}`,
    );
    return `${punct('{')}\n${lines.join(`${punct(',')}\n`)}\n${pad}${punct('}')}`;
  }
  // Unreachable for parsed JSON (undefined, bigint, symbol, function); render nothing rather than lie.
  return '';
}
