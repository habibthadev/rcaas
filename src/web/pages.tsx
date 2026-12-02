import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { DOCS } from '../generated/docs.js';
import { warmStars } from './github.js';
import { getEnv } from '../env.js';
import type { AppEnv } from '../types.js';
import { exampleResponse } from './docs-app.js';
import { DocsPageView } from './docs.js';
import { HomePage, NotFoundPage } from './home.js';
import { EXAMPLE_URLS, ReferencePage } from './reference.js';
import { getShowcase } from './showcase.js';
import { readOperations } from './spec.js';

const PAGE_CACHE = 'public, max-age=0, s-maxage=300, stale-while-revalidate=86400';

type Renderable = { toString(): string | Promise<string> };

async function html(c: Context<AppEnv>, node: Renderable, status: 200 | 404 = 200) {
  await warmStars(); // the layout reads the star count synchronously
  const body = await node.toString();
  c.header('Cache-Control', status === 200 ? PAGE_CACHE : 'no-store');
  return c.html(`<!doctype html>${body}`, status);
}

export function registerPages(app: OpenAPIHono<AppEnv>, spec: unknown): void {
  const publicUrl = getEnv().PUBLIC_URL;
  const operations = readOperations(spec);
  let examples: Promise<Record<string, unknown>> | undefined;

  const loadExamples = (): Promise<Record<string, unknown>> => {
    examples ??= Promise.all(
      operations.map(async (op) => {
        const { json } = await exampleResponse(EXAMPLE_URLS[op.path] ?? op.path);
        return [op.path, json] as const;
      }),
    ).then((pairs) => Object.fromEntries(pairs));
    return examples;
  };

  app.get('/', async (c) => html(c, HomePage({ data: await getShowcase(), publicUrl })));

  app.get('/docs', (c) => c.redirect('/docs/quickstart', 302));

  const base = publicUrl.replace(/\/$/, '');
  const withHost = (text: string): string => text.replaceAll('https://your-host', base);
  const text = (c: Context<AppEnv>, body: string, type: string) => {
    c.header('Cache-Control', PAGE_CACHE);
    c.header('Content-Type', `${type}; charset=utf-8`);
    return c.body(body);
  };

  // These bodies depend only on data fixed at registration time (operations, DOCS, base),
  // so build them once instead of on every request.
  const llmsTxt = [
    '# Random Color as a Service',
    '',
    '> Random colors over HTTP. GET requests, JSON responses, no key, no signup. Every response includes the seed that produced it, so any result can be replayed.',
    '',
    `Base URL: ${base}`,
    `OpenAPI 3.1: ${base}/openapi.json`,
    '',
    '## Endpoints',
    ...operations.map((o) => `- \`GET ${o.path}\`: ${o.summary}`),
    '',
    '## Docs',
    ...DOCS.map((p) => `- [${p.title}](${base}/docs/${p.slug}.md): ${p.description}`),
    '',
    '## Optional',
    `- [Everything in one file](${base}/llms-full.txt)`,
    `- [API reference](${base}/reference)`,
    '',
  ].join('\n');
  const llmsFullTxt = withHost(DOCS.map((p) => p.markdown).join('\n---\n\n'));
  const robotsTxt = `User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml\n`;
  const sitemapXml = (() => {
    const paths = ['/', '/reference', ...DOCS.map((p) => `/docs/${p.slug}`)];
    const urls = paths.map((p) => `  <url><loc>${base}${p}</loc></url>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  })();

  app.get('/docs/:slug', (c) => {
    const param = c.req.param('slug');
    const wantsMarkdown =
      param.endsWith('.md') || c.req.header('accept')?.includes('text/markdown');
    const slug = param.replace(/\.md$/, '');
    const page = DOCS.find((p) => p.slug === slug);
    if (!page) return html(c, NotFoundPage({ publicUrl }), 404);
    if (wantsMarkdown) {
      c.header('Vary', 'Accept');
      return text(c, withHost(page.markdown), 'text/markdown');
    }
    c.header('Vary', 'Accept');
    return html(c, DocsPageView({ page, pages: DOCS, publicUrl }));
  });

  // For agents: an index that says what exists, and the whole manual in one fetch.
  app.get('/llms.txt', (c) => text(c, llmsTxt, 'text/plain'));

  app.get('/llms-full.txt', (c) => text(c, llmsFullTxt, 'text/plain'));

  app.get('/robots.txt', (c) => text(c, robotsTxt, 'text/plain'));

  app.get('/sitemap.xml', (c) => text(c, sitemapXml, 'application/xml'));

  app.get('/reference', async (c) =>
    html(c, ReferencePage({ operations, examples: await loadExamples(), publicUrl })),
  );
}

export async function notFoundPage(): Promise<string> {
  await warmStars();
  const node: Renderable = NotFoundPage({ publicUrl: getEnv().PUBLIC_URL });
  return `<!doctype html>${await node.toString()}`;
}
