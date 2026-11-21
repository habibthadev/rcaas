import { animate } from 'animejs';
import { all, copyButton, copyText, initTabs, must, reducedMotion, scrollSpy } from './dom.js';

/* Mobile menu: open or closed, set in one place so aria, label and visibility cannot disagree */
const toggle = document.querySelector('.nav__toggle');
const menu = document.getElementById('menu');
if (toggle instanceof HTMLButtonElement && menu) {
  const setOpen = (open: boolean): void => {
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    menu.hidden = !open;
  };
  toggle.addEventListener('click', () => {
    setOpen(menu.hidden !== false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menu.hidden === false) {
      setOpen(false);
      toggle.focus();
    }
  });
  menu.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('a')) setOpen(false);
  });
  // Growing past the breakpoint shows the desktop nav; leave the menu state closed and consistent.
  window.matchMedia('(min-width: 900px)').addEventListener('change', (e) => {
    if (e.matches) setOpen(false);
  });
}

/* Copy buttons on code blocks, and on anything marked data-copy-text */
for (const pre of all(document, '.prose pre.shiki', HTMLPreElement)) {
  if (pre.closest('.example')) continue;
  const wrap = document.createElement('div');
  wrap.className = 'code code--wrap';
  pre.replaceWith(wrap);
  wrap.append(pre);
}
for (const code of all(document, '.code, .copyable, .example__res', HTMLElement)) {
  const pre = code.querySelector('pre');
  if (!pre || code.querySelector(':scope > .copy')) continue;
  const button = copyButton();
  button.addEventListener('click', () => void copyText(button, pre.textContent));
  code.append(button);
}
for (const button of all(document, '.copy[data-copy-text]', HTMLButtonElement)) {
  button.addEventListener('click', () => void copyText(button, button.dataset['copyText'] ?? ''));
}

/* Docs and reference dropdowns float over the page on mobile. Escape or a tap outside closes them. */
const dropdowns = all(document, '.docs__menu', HTMLDetailsElement);
if (dropdowns.length > 0) {
  const closeAll = (): void => {
    for (const d of dropdowns) d.open = false;
  };
  document.addEventListener('keydown', (e) => {
    const open = dropdowns.find((d) => d.open);
    if (e.key === 'Escape' && open) {
      closeAll();
      open.querySelector('summary')?.focus();
    }
  });
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Node)) return;
    for (const d of dropdowns) if (d.open && !d.contains(target)) d.open = false;
  });
  for (const d of dropdowns) {
    d.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('a')) d.open = false;
    });
  }
}

/* Language tabs (homepage code sample) */
for (const list of all(document, '.build [role="tablist"]', HTMLElement)) {
  initTabs(list, (tab, tabs) => {
    for (const t of tabs) {
      const panel = document.getElementById(t.getAttribute('aria-controls') ?? '');
      if (panel) panel.hidden = t !== tab;
      if (t === tab && panel && !reducedMotion())
        animate(panel, { opacity: [0, 1], translateY: [6, 0], duration: 320, ease: 'outQuad' });
    }
  });
}

/* FAQ: answers ease open. A running animation is cancelled before the next one starts. */
const faqRuns = new WeakMap<HTMLElement, { cancel(): unknown }>();
for (const d of all(document, '.faq details', HTMLDetailsElement)) {
  d.addEventListener('toggle', () => {
    const answer = must(d, '.faq__a', HTMLElement);
    faqRuns.get(answer)?.cancel();
    answer.style.height = '';
    if (!d.open || reducedMotion()) return;
    faqRuns.set(
      answer,
      animate(answer, {
        height: [0, answer.scrollHeight],
        opacity: [0, 1],
        duration: 320,
        ease: 'outQuad',
        onComplete: () => {
          answer.style.height = '';
        },
      }),
    );
  });
}

/* Docs: highlight the current section in "On this page" */
const tocLinks = all(document, '.toc a', HTMLAnchorElement);
if (tocLinks.length > 0) {
  const byId = new Map(tocLinks.map((a) => [decodeURIComponent(a.hash.slice(1)), a]));
  const headings = [...byId.keys()].flatMap((id) => document.getElementById(id) ?? []);
  scrollSpy(headings, '-80px 0px -70% 0px', (id) => {
    for (const a of tocLinks) a.removeAttribute('aria-current');
    byId.get(id)?.setAttribute('aria-current', 'location');
  });
}
