import { animate, stagger } from 'animejs';
import { jsonToHtml } from '../lib/json-html.js';
import {
  all,
  copyButton,
  copyText,
  initTabs,
  isRecord,
  machine,
  must,
  reducedMotion,
  retryAfterSeconds,
  scrollSpy,
} from './dom.js';

const LANGS = ['curl', 'JavaScript', 'Python', 'Go'] as const;
type Lang = (typeof LANGS)[number];

function snippet(lang: Lang, absolute: string): string {
  switch (lang) {
    case 'curl':
      return `curl "${absolute}"`;
    case 'JavaScript':
      return `const res = await fetch("${absolute}");\nconst json = await res.json();\nconsole.log(json.data);`;
    case 'Python':
      return `import requests\n\nres = requests.get("${absolute}")\nprint(res.json()["data"])`;
    case 'Go':
      return `res, err := http.Get("${absolute}")\nif err != nil {\n\tlog.Fatal(err)\n}\ndefer res.Body.Close()\n\nvar body map[string]any\njson.NewDecoder(res.Body).Decode(&body)`;
  }
}

function buildUrl(form: HTMLFormElement, path: string): string {
  const params = new URLSearchParams();
  for (const [key, value] of new FormData(form)) {
    if (typeof value === 'string' && value.trim() !== '') params.set(key, value.trim());
  }
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/** Every hex string under a "hex" key, in order, without duplicates. */
function collectHexes(value: unknown, out: Set<string> = new Set()): string[] {
  if (Array.isArray(value)) for (const v of value) collectHexes(v, out);
  else if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'hex' && typeof v === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v))
        out.add(v);
      else if (k !== 'name') collectHexes(v, out); // name.hex is the nearest named color, not the result
    }
  }
  return [...out];
}

function setup(op: HTMLElement): void {
  const path = op.dataset['path'] ?? '';
  const form = must(op, '[data-form]', HTMLFormElement);
  const urlEl = must(op, '[data-url]', HTMLElement);
  const snippetEl = must(op, '[data-snippet]', HTMLElement);
  const result = must(op, '[data-result]', HTMLElement);
  const meta = must(op, '[data-meta]', HTMLElement);
  const bodyEl = must(op, '[data-body]', HTMLElement);
  const swatches = must(op, '[data-swatches]', HTMLElement);
  const headersWrap = must(op, '[data-headers-wrap]', HTMLDetailsElement);
  const headersEl = must(op, '[data-headers]', HTMLElement);
  const submit = must(op, 'button[type="submit"]', HTMLButtonElement);
  let lang: Lang = 'curl';

  const refresh = (): void => {
    const url = buildUrl(form, path);
    urlEl.textContent = url;
    snippetEl.textContent = snippet(lang, `${location.origin}${url}`);
  };

  const holder = must(op, '.snippet', HTMLElement);
  const copy = copyButton();
  copy.addEventListener('click', () => void copyText(copy, snippetEl.textContent));
  holder.append(copy);

  initTabs(must(op, '[role="tablist"]', HTMLElement), (tab) => {
    lang = LANGS.find((l) => l === tab.dataset['lang']) ?? 'curl';
    refresh();
  });

  form.addEventListener('input', refresh);
  form.addEventListener('change', refresh);
  form.addEventListener('reset', () => {
    window.setTimeout(refresh, 0);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }
    void send();
  });

  /* sender state machine
     idle     nothing sent yet, or the last response is on screen
     sending  one request in flight; submit is locked so responses cannot land out of order
     limited  429; submit stays locked until Retry-After passes, then returns to idle */
  type Sender = { kind: 'idle' } | { kind: 'sending' } | { kind: 'limited'; seconds: number };
  let unlock: number | undefined;
  const sender = machine<Sender>({ kind: 'idle' }, (state) => {
    submit.disabled = state.kind !== 'idle';
    result.toggleAttribute('aria-busy', state.kind === 'sending');
    const label = submit.querySelector('span');
    if (label) {
      label.textContent =
        state.kind === 'sending'
          ? 'Sending'
          : state.kind === 'limited'
            ? `Retry in ${state.seconds}s`
            : 'Send request';
    }
  });

  function lock(seconds: number): void {
    sender.send({ kind: 'limited', seconds });
    window.clearTimeout(unlock);
    unlock = window.setTimeout(() => {
      sender.send({ kind: 'idle' });
    }, seconds * 1000);
  }

  async function send(): Promise<void> {
    if (sender.state.kind !== 'idle') return;
    sender.send({ kind: 'sending' });
    const url = buildUrl(form, path);
    const start = performance.now();
    let retry: number | null = null;
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      const text = await res.text();
      const ms = Math.round(performance.now() - start);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }

      meta.replaceChildren();
      const status = document.createElement('span');
      status.className = `status ${res.ok ? 'status--ok' : 'status--err'}`;
      status.textContent = String(res.status);
      meta.append(status, tag(`${ms} ms`), tag(`${new Blob([text]).size} bytes`));
      const cache = res.headers.get('cache-control');
      if (cache) meta.append(tag(cache.startsWith('no-store') ? 'not cacheable' : 'cacheable'));
      const remaining = res.headers.get('ratelimit-remaining');
      if (remaining !== null) meta.append(tag(`${remaining} requests left`));

      bodyEl.innerHTML = parsed === undefined ? '' : jsonToHtml(parsed);
      if (parsed === undefined) bodyEl.textContent = text;

      const lines = [...res.headers.entries()]
        .filter(([k]) => /^(ratelimit|retry-after|x-request-id|cache-control|content-type)/.test(k))
        .map(([k, v]) => `${k}: ${v}`);
      headersEl.textContent = lines.join('\n');
      headersWrap.hidden = lines.length === 0;

      swatches.replaceChildren(
        ...collectHexes(parsed)
          .slice(0, 12)
          .map((hex) => {
            const chip = document.createElement('span');
            const dot = document.createElement('i');
            dot.style.setProperty('--c', hex);
            chip.append(dot, hex);
            return chip;
          }),
      );
      if (!reducedMotion()) {
        animate(all(swatches, 'span', HTMLElement), {
          scale: [0.85, 1],
          opacity: [0, 1],
          delay: stagger(28),
          duration: 360,
          ease: 'outBack',
        });
      }
      if (res.status === 429) retry = retryAfterSeconds(res);
    } catch {
      meta.replaceChildren();
      const status = document.createElement('span');
      status.className = 'status status--err';
      status.textContent = 'failed';
      meta.append(status, tag('could not reach the API'));
    }
    if (retry !== null) lock(retry);
    else sender.send({ kind: 'idle' });
  }

  refresh();
}

function tag(text: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = 'result__tag';
  el.textContent = text;
  return el;
}

const ops = all(document, '.op', HTMLElement);
for (const op of ops) setup(op);

/* Sidebar follows the endpoint in view */
const links = new Map(
  all(document, '[data-spy]', HTMLAnchorElement).map((a) => [a.dataset['spy'] ?? '', a]),
);
scrollSpy(ops, '-25% 0px -65% 0px', (id) => {
  for (const a of links.values()) a.removeAttribute('aria-current');
  links.get(id)?.setAttribute('aria-current', 'location');
});
