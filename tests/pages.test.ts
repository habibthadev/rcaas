import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetStars, warmStars } from '../src/web/github.js';
import { createMemoryLimiter } from '../src/middleware/rate-limit.js';

const app = createApp({ limiter: createMemoryLimiter(10_000), trustProxy: true });

describe('pages', () => {
  it.each(['/', '/docs/quickstart', '/reference'])('%s renders HTML', async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const text = await res.text();
    expect(text.startsWith('<!doctype html>')).toBe(true);
    expect(text).not.toContain('https://your-host');
  });

  it('redirects /docs to the first docs page', async () => {
    const res = await app.request('/docs');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/docs/quickstart');
  });

  it('serves an HTML 404 for unknown pages and JSON 404 for unknown API paths', async () => {
    const page = await app.request('/nope');
    expect(page.status).toBe(404);
    expect(page.headers.get('content-type')).toContain('text/html');
    const api = await app.request('/v1/nope');
    expect(api.status).toBe(404);
    expect(api.headers.get('content-type')).toContain('application/json');
  });

  it('publishes an OpenAPI 3.1 document', async () => {
    const res = await app.request('/openapi.json');
    expect(res.status).toBe(200);
    const doc: unknown = await res.json();
    expect(doc).toMatchObject({ openapi: '3.1.0' });
  });

  it('sends a CSP header on pages', async () => {
    const res = await app.request('/');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
  });

  it('serves a markdown twin of every docs page, by suffix and by Accept header', async () => {
    const bySuffix = await app.request('/docs/quickstart.md');
    expect(bySuffix.status).toBe(200);
    expect(bySuffix.headers.get('content-type')).toContain('text/markdown');
    const md = await bySuffix.text();
    expect(md.startsWith('# Quickstart')).toBe(true);
    expect(md).toContain('GET /v1/color?format=oklch&seed=hello');
    expect(md).not.toMatch(/<(Example|Endpoint|Callout|FormatTable)/);
    expect(md).not.toContain('https://your-host');

    const byAccept = await app.request('/docs/quickstart', {
      headers: { accept: 'text/markdown' },
    });
    expect(await byAccept.text()).toBe(md);
  });

  it('serves llms.txt, llms-full.txt, robots.txt and sitemap.xml', async () => {
    const index = await (await app.request('/llms.txt')).text();
    expect(index).toContain('/openapi.json');
    expect(index).toContain('GET /v1/color');
    const full = await app.request('/llms-full.txt');
    expect(full.status).toBe(200);
    expect(await (await app.request('/robots.txt')).text()).toContain('Sitemap:');
    expect(await (await app.request('/sitemap.xml')).text()).toContain('/docs/quickstart');
  });

  it('credits the author and links the repo from every page', async () => {
    const text = await (await app.request('/')).text();
    expect(text).toContain('href="https://www.habibthadev.tech/"');
    expect(text).toContain('href="https://github.com/habibthadev/random-color-as-a-service"');
  });

  it('advertises a social image, and keeps 404s out of search', async () => {
    const home = await (await app.request('/')).text();
    expect(home).toContain('property="og:image"');
    expect(home).toContain('/og.png');
    expect(home).toContain('summary_large_image');
    expect(home).not.toContain('content="noindex"');
    const lost = await (await app.request('/nope')).text();
    expect(lost).toContain('content="noindex"');
  });

  it('sets production security headers', async () => {
    const res = await app.request('/');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('shows the GitHub star count once known, and still renders without it', async () => {
    resetStars();
    expect(await (await app.request('/')).text()).not.toContain(' stars"');
    await warmStars(() => Promise.resolve(Response.json({ stargazers_count: 1234 })));
    const text = await (await app.request('/')).text();
    expect(text).toContain('aria-label="1234 stars"');
    expect(text).toContain('1.2k');
    resetStars();
  });
});
