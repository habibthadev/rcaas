import { raw } from 'hono/html';
import { DOCS, type DocPage } from '../generated/docs.js';
import { Icon, Layout } from './layout.js';

const GROUP_ORDER = ['Start', 'Endpoints', 'Reference'];

/** The docs never change after startup, so group them once instead of on every render. */
const NAV_GROUPS = GROUP_ORDER.map((name) => ({
  name,
  pages: DOCS.filter((p) => p.group === name),
}));

/**
 * Host-substituted page HTML, keyed by slug + base. The pages carry a
 * https://your-host placeholder and run up to ~30KB, so the substitution is
 * worth doing once per process instead of on every request.
 */
const htmlCache = new Map<string, string>();

function substitutedHtml(page: DocPage, publicUrl: string): string {
  const base = publicUrl.replace(/\/$/, '');
  const key = `${base}|${page.slug}`;
  let hit = htmlCache.get(key);
  if (hit === undefined) {
    hit = page.html.replaceAll('https://your-host', base);
    htmlCache.set(key, hit);
  }
  return hit;
}

export function DocsNav(props: { current: string }) {
  return (
    <details class="docs__menu" id="docs-menu">
      <summary>
        Documentation
        <Icon name="keyboard_arrow_down" size={22} />
      </summary>
      <div>
        {NAV_GROUPS.map((g) => (
          <div class="nav-group">
            <h2>{g.name}</h2>
            {g.pages.map((p) => (
              <a
                class="nav-item"
                href={`/docs/${p.slug}`}
                aria-current={p.slug === props.current ? 'page' : undefined}
              >
                {p.title}
              </a>
            ))}
          </div>
        ))}
        <div class="nav-group">
          <h2>Try it</h2>
          <a class="nav-item" href="/reference">
            API reference
          </a>
        </div>
      </div>
    </details>
  );
}

export function DocsPageView(props: {
  page: DocPage;
  pages: readonly DocPage[];
  publicUrl: string;
}) {
  const { page, pages } = props;
  const i = pages.findIndex((p) => p.slug === page.slug);
  const prev = pages[i - 1];
  const next = pages[i + 1];
  const html = substitutedHtml(page, props.publicUrl);
  const toc = page.headings.filter((h) => h.level === 2 || h.level === 3);

  return (
    <Layout
      title={page.title}
      description={page.description}
      path={`/docs/${page.slug}`}
      publicUrl={props.publicUrl}
      current="docs"
      markdownHref={`/docs/${page.slug}.md`}
    >
      <div class={`container docs${toc.length > 1 ? ' docs--toc' : ''}`}>
        <aside class="docs__nav" aria-label="Documentation">
          <DocsNav current={page.slug} />
        </aside>
        <article class="docs__main">
          <div class="prose">
            <h1 class="doc-title">{page.title}</h1>
            <p class="doc-lede">{page.description}</p>
            {raw(html)}
          </div>
          <nav class="pager" aria-label="Previous and next">
            {prev ? (
              <a class="prev" href={`/docs/${prev.slug}`}>
                <small>
                  <Icon name="arrow_back" size={16} /> Previous
                </small>
                <span>{prev.title}</span>
              </a>
            ) : (
              <span />
            )}
            {next ? (
              <a class="next" href={`/docs/${next.slug}`}>
                <small>
                  Next <Icon name="arrow_forward" size={16} />
                </small>
                <span>{next.title}</span>
              </a>
            ) : null}
          </nav>
        </article>
        {toc.length > 1 ? (
          <nav class="toc" aria-label="On this page">
            <h2>On this page</h2>
            {toc.map((h) => (
              <a href={`#${h.id}`} data-depth={String(h.level)}>
                {h.text}
              </a>
            ))}
          </nav>
        ) : null}
      </div>
    </Layout>
  );
}
