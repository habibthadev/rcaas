import { animate, createTimeline, stagger } from 'animejs';
import { escapeHtml, jsonToHtml } from '../lib/json-html.js';
import { all, isRecord, machine, must, reducedMotion, retryAfterSeconds } from './dom.js';

const demo = must(document, '#demo', HTMLElement);
const swatch = must(demo, '#demo-swatch', HTMLElement);
const nameEl = must(demo, '#demo-name', HTMLElement);
const hexEl = must(demo, '#demo-hex', HTMLElement);
const valueEl = must(demo, '#demo-value', HTMLElement);
const urlEl = must(demo, '#demo-url', HTMLElement);
const jsonEl = must(demo, '#demo-json code', HTMLElement);
const statusEl = must(demo, '#demo-status', HTMLElement);
const msEl = must(demo, '#demo-ms', HTMLElement);
const roll = must(demo, '#demo-roll', HTMLButtonElement);
const endpoint = demo.dataset['endpoint'] ?? '/v1/color';
const motion = !reducedMotion();

/* ---------- entrance: one orchestrated moment ----------
   html[data-motion] is pending -> playing -> done. boot.ts sets pending; we own playing and done. */
function intro(): void {
  const root = document.documentElement;
  if (!motion || root.dataset['motion'] !== 'pending') return;
  root.dataset['motion'] = 'playing';
  createTimeline({
    defaults: { ease: 'outExpo' },
    onComplete: () => {
      root.dataset['motion'] = 'done';
    },
  })
    .add('[data-line]', { translateY: ['112%', '0%'], duration: 1100, delay: stagger(120) }, 0)
    .add('.pill', { opacity: [0, 1], translateY: [10, 0], duration: 700 }, 80)
    .add(
      '.lede, .cta-row',
      { opacity: [0, 1], translateY: [14, 0], duration: 800, delay: stagger(90) },
      380,
    )
    .add('#demo', { opacity: [0, 1], translateY: [28, 0], duration: 1100 }, 560)
    .add(
      '#demo-swatch',
      {
        backgroundColor: ['#ffffff', getComputedStyle(swatch).getPropertyValue('--swatch').trim()],
        duration: 1400,
      },
      700,
    );
}
intro();

/* ---------- demo ---------- */
interface Shown {
  hex: string;
  name: string;
  value: string;
}

function readShown(json: unknown): Shown | null {
  if (!isRecord(json) || !isRecord(json['data'])) return null;
  const { hex, value, name } = json['data'];
  if (
    typeof hex !== 'string' ||
    typeof value !== 'string' ||
    !isRecord(name) ||
    typeof name['name'] !== 'string'
  )
    return null;
  return { hex, value, name: name['name'] };
}

/** Black or white ink, whichever has the higher WCAG contrast against the swatch. */
function inkFor(hex: string): string {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  const lin = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return 1.05 / (l + 0.05) > (l + 0.05) / 0.05 ? '#fff' : '#000';
}

function setWords(el: HTMLElement, text: string): void {
  const parts = text.split(' ').flatMap((word, i) => {
    const span = document.createElement('span');
    span.textContent = word;
    return i === 0 ? [span] : [document.createTextNode(' '), span];
  });
  el.replaceChildren(...parts);
  if (motion) {
    animate(all(el, 'span', HTMLElement), {
      translateY: [10, 0],
      opacity: [0, 1],
      duration: 520,
      delay: stagger(40),
      ease: 'outQuad',
    });
  }
}

/* ---------- demo state machine ----------
   idle    server-rendered color on screen, nothing in flight
   loading a request is in flight; a newer request aborts it, so the last click always wins
   ok      a 200 was drawn
   failed  non-200 (the response is still shown) or the network died
   limited 429; the roll button stays locked until Retry-After passes, then returns to idle */
type DemoState =
  | { kind: 'idle' }
  | { kind: 'loading'; abort: AbortController }
  | { kind: 'ok'; shown: Shown; status: number; ms: number }
  | { kind: 'failed'; status: number | null; ms: number }
  | { kind: 'limited'; seconds: number };

let unlock: number | undefined;

const view = machine<DemoState>({ kind: 'idle' }, (state) => {
  roll.disabled = state.kind === 'loading' || state.kind === 'limited';
  roll.setAttribute('aria-busy', String(state.kind === 'loading'));
  if (state.kind === 'ok') {
    statusEl.textContent = String(state.status);
    statusEl.className = 'status status--ok';
    msEl.textContent = `${state.ms} ms`;
    const { shown } = state;
    swatch.style.setProperty('--swatch-ink', inkFor(shown.hex));
    swatch.dataset['tone'] = inkFor(shown.hex) === '#000' ? 'light' : 'dark';
    if (motion) animate(swatch, { backgroundColor: shown.hex, duration: 700, ease: 'outExpo' });
    else swatch.style.backgroundColor = shown.hex;
    setWords(nameEl, shown.name);
    hexEl.textContent = shown.hex;
    setWords(valueEl, shown.value);
  } else if (state.kind === 'failed') {
    statusEl.textContent = state.status === null ? 'offline' : String(state.status);
    statusEl.className = 'status status--err';
    msEl.textContent = state.status === null ? 'could not reach the API' : `${state.ms} ms`;
  } else if (state.kind === 'limited') {
    statusEl.textContent = '429';
    statusEl.className = 'status status--err';
    msEl.textContent = `rate limited, back in ${state.seconds}s`;
  }
});

async function load(format: string): Promise<void> {
  if (view.state.kind === 'loading') view.state.abort.abort();
  if (view.state.kind === 'limited') return;
  const abort = new AbortController();
  view.send({ kind: 'loading', abort });
  const url = `${endpoint}?format=${encodeURIComponent(format)}`;
  const start = performance.now();
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: abort.signal });
    const json: unknown = await res.json();
    const ms = Math.round(performance.now() - start);
    urlEl.innerHTML = `${endpoint}?format=<b>${escapeHtml(format)}</b>`;
    jsonEl.innerHTML = jsonToHtml(json);
    const shown = readShown(json);
    if (res.status === 429) {
      const seconds = retryAfterSeconds(res);
      view.send({ kind: 'limited', seconds });
      window.clearTimeout(unlock);
      unlock = window.setTimeout(() => {
        view.send({ kind: 'idle' });
      }, seconds * 1000);
    } else if (res.ok && shown) view.send({ kind: 'ok', shown, status: res.status, ms });
    else view.send({ kind: 'failed', status: res.status, ms });
  } catch {
    if (abort.signal.aborted) return; // superseded: the newer request owns the screen
    view.send({ kind: 'failed', status: null, ms: 0 });
  }
}

const formatInputs = all(demo, 'input[name="format"]', HTMLInputElement);
const currentFormat = (): string => formatInputs.find((i) => i.checked)?.value ?? 'oklch';

roll.addEventListener('click', () => {
  void load(currentFormat());
  const icon = roll.querySelector('svg');
  if (motion && icon) animate(icon, { rotate: '+=360', duration: 600, ease: 'outBack' });
});
for (const input of formatInputs) {
  input.addEventListener('change', () => {
    void load(input.value);
  });
}
document.addEventListener('keydown', (e) => {
  const target = e.target;
  const typing =
    target instanceof HTMLElement &&
    (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName));
  if (e.key.toLowerCase() === 'r' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) roll.click();
});
