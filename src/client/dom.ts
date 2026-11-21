import { ICONS, type IconName } from '../generated/icons.js';

export function must<T extends Element>(root: ParentNode, selector: string, type: new () => T): T {
  const el = root.querySelector(selector);
  if (!(el instanceof type)) throw new Error(`Expected ${selector} to be a ${type.name}`);
  return el;
}

export function all<T extends Element>(root: ParentNode, selector: string, type: new () => T): T[] {
  return [...root.querySelectorAll(selector)].filter((el): el is T => el instanceof type);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const reducedMotion = (): boolean =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function iconSvg(name: IconName, size = 16): string {
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true" focusable="false"><path d="${ICONS[name]}"/></svg>`;
}

export function copyButton(label = 'Copy'): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy';
  button.innerHTML = `${iconSvg('content_copy')}<span>${label}</span>`;
  return button;
}

const copyTimers = new WeakMap<HTMLButtonElement, number>();

/** copy: idle -> done | failed -> idle. A second click restarts the clock instead of racing the first. */
export async function copyText(button: HTMLButtonElement, text: string): Promise<void> {
  const label = button.querySelector('span');
  const pending = copyTimers.get(button);
  if (pending !== undefined) window.clearTimeout(pending);
  try {
    await navigator.clipboard.writeText(text);
    button.dataset['done'] = 'true';
    if (label) label.textContent = 'Copied';
  } catch {
    delete button.dataset['done'];
    if (label) label.textContent = 'Press Ctrl+C';
  }
  copyTimers.set(
    button,
    window.setTimeout(() => {
      delete button.dataset['done'];
      if (label) label.textContent = 'Copy';
      copyTimers.delete(button);
    }, 1600),
  );
}

/**
 * A state holder with one render function. Widgets describe every state as a union member and draw
 * from it, so "what is on screen" is always a function of one value, never of leftover flags.
 */
export interface Machine<S> {
  readonly state: S;
  send(next: S): void;
}

export function machine<S>(initial: S, render: (next: S, prev: S) => void): Machine<S> {
  let current = initial;
  render(initial, initial);
  return {
    get state() {
      return current;
    },
    send(next) {
      const prev = current;
      current = next;
      render(next, prev);
    },
  };
}

/** Roving-tabindex tablist: click, arrows, Home and End. Selection is reported once per change. */
export function initTabs(
  list: HTMLElement,
  onSelect: (tab: HTMLButtonElement, tabs: HTMLButtonElement[]) => void,
): void {
  const tabs = all(list, '[role="tab"]', HTMLButtonElement);
  const select = (tab: HTMLButtonElement, focus: boolean): void => {
    for (const t of tabs) {
      t.setAttribute('aria-selected', String(t === tab));
      t.tabIndex = t === tab ? 0 : -1;
    }
    onSelect(tab, tabs);
    if (focus) tab.focus();
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => {
      select(tab, false);
    });
    tab.addEventListener('keydown', (e) => {
      const target =
        e.key === 'ArrowRight'
          ? tabs[(i + 1) % tabs.length]
          : e.key === 'ArrowLeft'
            ? tabs[(i - 1 + tabs.length) % tabs.length]
            : e.key === 'Home'
              ? tabs[0]
              : e.key === 'End'
                ? tabs[tabs.length - 1]
                : undefined;
      if (target) {
        e.preventDefault();
        select(target, true);
      }
    });
  });
}

/** Reports which element is currently under the reading line. Exactly one is active at a time. */
export function scrollSpy(
  targets: Element[],
  rootMargin: string,
  onActive: (id: string) => void,
): void {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) if (entry.isIntersecting) onActive(entry.target.id);
    },
    { rootMargin },
  );
  for (const t of targets) observer.observe(t);
}

/** Resolves when a response says how long to wait, in whole seconds, from Retry-After. */
export function retryAfterSeconds(res: Response): number {
  const n = Number(res.headers.get('retry-after'));
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 1;
}
