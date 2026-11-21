import type { Child } from 'hono/jsx';
import { ASSETS } from '../generated/assets.js';
import { ICONS, type IconName } from '../generated/icons.js';
import { cachedStars, formatStars, REPO_URL } from './github.js';

export function Icon(props: { name: IconName; size?: number }) {
  const size = props.size ?? 20;
  return (
    <svg
      class="icon"
      width={size}
      height={size}
      viewBox="0 -960 960 960"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d={ICONS[props.name]} />
    </svg>
  );
}

export function BrandMark() {
  return (
    <svg class="brand__mark" viewBox="0 0 28 28" aria-hidden="true">
      <rect width="13" height="13" rx="4" style="fill:#000" />
      <rect x="15" width="13" height="13" rx="4" style="fill:var(--tile-strong)" />
      <rect y="15" width="13" height="13" rx="4" style="fill:var(--tile-strong)" />
      <rect x="15" y="15" width="13" height="13" rx="6.5" style="fill:#000" />
    </svg>
  );
}

export type NavKey = 'home' | 'docs' | 'reference';

interface LayoutProps {
  title: string;
  description: string;
  path: string;
  publicUrl: string;
  current?: NavKey;
  scripts?: string[];
  /** Markdown twin of this page, advertised to agents. */
  markdownHref?: string;
  /** Keep this page out of search indexes (404s). */
  noindex?: boolean;
  children?: Child;
}

const SITE = 'Random Color as a Service';

/** Content-hashed URL for a built file, so it can be cached forever. */
export function asset(name: string): string {
  const url = ASSETS[name];
  if (!url) throw new Error(`Unknown asset ${name}. Run pnpm build:assets.`);
  return url;
}

export function Layout(props: LayoutProps) {
  const url = `${props.publicUrl.replace(/\/$/, '')}${props.path}`;
  const fullTitle =
    props.path === '/' ? `${SITE}: random colors over HTTP` : `${props.title} | ${SITE}`;
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{fullTitle}</title>
        <meta name="description" content={props.description} />
        <meta name="theme-color" content="#ffffff" />
        {props.noindex ? <meta name="robots" content="noindex" /> : null}
        <link rel="canonical" href={url} />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt" />
        {props.markdownHref ? (
          <link rel="alternate" type="text/markdown" href={props.markdownHref} />
        ) : null}
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content={SITE} />
        <meta property="og:title" content={fullTitle} />
        <meta property="og:description" content={props.description} />
        <meta property="og:url" content={url} />
        <meta property="og:image" content={`${props.publicUrl.replace(/\/$/, '')}/og.png`} />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta
          property="og:image:alt"
          content="Random Color as a Service. Random colors over HTTP, in every format."
        />
        <meta name="twitter:card" content="summary_large_image" />
        <link
          rel="preload"
          href={asset('geist.woff2')}
          as="font"
          type="font/woff2"
          crossorigin="anonymous"
        />
        <link
          rel="preload"
          href={asset('source-sans-3.woff2')}
          as="font"
          type="font/woff2"
          crossorigin="anonymous"
        />
        <link rel="stylesheet" href={asset('app.css')} />
        <script src={asset('boot.js')}></script>
      </head>
      <body>
        <a class="skip-link" href="#main">
          Skip to content
        </a>
        <Header current={props.current} />
        <main id="main">{props.children}</main>
        <Footer />
        <script type="module" src={asset('main.js')}></script>
        {(props.scripts ?? []).map((name) => (
          <script type="module" src={asset(name)}></script>
        ))}
      </body>
    </html>
  );
}

const NAV: { key: NavKey; href: string; label: string }[] = [
  { key: 'docs', href: '/docs/quickstart', label: 'Docs' },
  { key: 'reference', href: '/reference', label: 'API reference' },
];

function GitHubMark(props: { size?: number }) {
  const size = props.size ?? 18;
  return (
    <svg class="icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="currentColor"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
      />
    </svg>
  );
}

function StarCount() {
  const stars = cachedStars();
  if (stars === null) return null;
  return (
    <span class="gh__stars" aria-label={`${stars} stars`}>
      <Icon name="star" size={14} />
      {formatStars(stars)}
    </span>
  );
}

function GitHubLink(props: { class: string }) {
  return (
    <a
      class={props.class}
      href={REPO_URL}
      rel="noopener"
      aria-label="Random Color as a Service on GitHub"
    >
      <GitHubMark />
      <span class="gh__text">GitHub</span>
      <StarCount />
    </a>
  );
}

function Header(props: { current: NavKey | undefined }) {
  return (
    <header class="site-header">
      <div class="container nav">
        <a class="brand" href="/">
          <BrandMark />
          <span class="brand__name">Random Color as a Service</span>
          <span class="brand__short">RCaaS</span>
        </a>
        <nav class="nav__links" aria-label="Primary">
          {NAV.map((item) => (
            <a
              class="nav__link"
              href={item.href}
              aria-current={props.current === item.key ? 'page' : undefined}
            >
              {item.label}
            </a>
          ))}
          <a class="nav__link" href="/openapi.json">
            OpenAPI
          </a>
        </nav>
        <GitHubLink class="gh nav__gh" />
        <a class="btn btn--ink btn--sm nav__cta" href="/reference#get-v1-color">
          Try the API
        </a>
        <button
          class="nav__toggle"
          type="button"
          aria-expanded="false"
          aria-controls="menu"
          aria-label="Open menu"
        >
          <Icon name="menu" size={26} />
        </button>
      </div>
      <nav class="menu" id="menu" aria-label="Mobile" hidden>
        {NAV.map((item) => (
          <a href={item.href}>
            {item.label}
            <Icon name="arrow_forward" />
          </a>
        ))}
        <a href="/openapi.json">
          OpenAPI document
          <Icon name="arrow_outward" />
        </a>
        <a href={REPO_URL} rel="noopener">
          <span class="gh__label">
            <GitHubMark size={20} />
            GitHub
            <StarCount />
          </span>
          <Icon name="arrow_outward" />
        </a>
      </nav>
    </header>
  );
}

function Footer() {
  return (
    <footer class="site-footer">
      <div class="container">
        <div class="footer__grid">
          <div class="footer__brand">
            <a class="brand" href="/">
              <BrandMark />
              <span>Random Color as a Service</span>
            </a>
            <p>Random colors over HTTP. Free to use, with limits that are written down.</p>
          </div>
          <div class="footer__cols">
            <nav class="footer__col" aria-label="Learn">
              <h2>Learn</h2>
              <a href="/docs/quickstart">Quickstart</a>
              <a href="/docs/formats">Formats</a>
              <a href="/docs/seeds-and-caching">Seeds and caching</a>
              <a href="/docs/errors-and-limits">Errors and limits</a>
            </nav>
            <nav class="footer__col" aria-label="Endpoints">
              <h2>Endpoints</h2>
              <a href="/docs/colors">Random colors</a>
              <a href="/docs/palettes">Palettes</a>
              <a href="/docs/gradients">Gradients</a>
              <a href="/docs/contrast">Contrast</a>
              <a href="/docs/convert">Convert and name</a>
            </nav>
            <nav class="footer__col" aria-label="Build">
              <h2>Build</h2>
              <a href="/reference">API reference</a>
              <a href="/openapi.json">OpenAPI document</a>
              <a href="/docs/self-hosting">Self-hosting</a>
              <a href="/health">Status</a>
            </nav>
          </div>
        </div>
        <div class="footer__legal">
          <span>
            Color names from the color-name-list project, MIT license. Icons from Material Symbols,
            Apache 2.0.
          </span>
          <span>Fonts: Geist and Source Sans 3, SIL Open Font License.</span>
        </div>
        <div class="footer__credit">
          <span>
            Built by{' '}
            <a href="https://www.habibthadev.tech/" target="_blank" rel="noopener">
              habibthadev
            </a>
          </span>
          <GitHubLink class="gh gh--footer" />
        </div>
      </div>
    </footer>
  );
}
