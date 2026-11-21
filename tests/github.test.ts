import { beforeEach, describe, expect, it } from 'vitest';
import {
  cachedStars,
  formatStars,
  resetStars,
  warmStars,
  type Fetcher,
} from '../src/web/github.js';

const ok =
  (stars: number): Fetcher =>
  () =>
    Promise.resolve(Response.json({ stargazers_count: stars }));
const down: Fetcher = () => Promise.resolve(new Response('nope', { status: 503 }));

describe('star count', () => {
  beforeEach(resetStars);

  it('is null until GitHub answers, then cached', async () => {
    expect(cachedStars()).toBeNull();
    await warmStars(ok(42));
    expect(cachedStars()).toBe(42);
  });

  it('does not refetch while fresh', async () => {
    let calls = 0;
    const counting: Fetcher = (url, init) => {
      calls += 1;
      return ok(7)(url, init);
    };
    await warmStars(counting, () => 0);
    await warmStars(counting, () => 1000);
    expect(calls).toBe(1);
  });

  it('keeps the last good value when a refresh fails', async () => {
    await warmStars(ok(10), () => 0);
    await warmStars(down, () => 2 * 60 * 60 * 1000);
    await new Promise((r) => setTimeout(r, 0));
    expect(cachedStars()).toBe(10);
  });

  it('shows no count, and does not throw, when GitHub is down on first load', async () => {
    await expect(warmStars(down)).resolves.toBeUndefined();
    expect(cachedStars()).toBeNull();
  });

  it('rejects a malformed response instead of rendering garbage', async () => {
    await warmStars(() => Promise.resolve(Response.json({ stargazers_count: 'many' })));
    expect(cachedStars()).toBeNull();
  });

  it('formats counts', () => {
    expect([0, 999, 1000, 1250, 12400].map(formatStars)).toEqual(['0', '999', '1k', '1.3k', '12k']);
  });
});
