// Classic script, runs in <head> before first paint. Entrance motion is a three-state machine kept on
// <html data-motion>: pending (elements hidden, waiting for the page script), playing (the script owns
// the timeline), done (everything visible, nothing hidden). If the page script never starts, pending
// falls through to done after 3 seconds, so a stalled script cannot leave a blank page.
const root = document.documentElement;
if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
  root.dataset['motion'] = 'pending';
  window.setTimeout(() => {
    if (root.dataset['motion'] === 'pending') root.dataset['motion'] = 'done';
  }, 3000);
}
