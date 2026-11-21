import { raw } from 'hono/html';
import { SNIPPET_HTML } from '../generated/snippets.js';
import { jsonToHtml } from '../lib/json-html.js';
import { Icon, Layout } from './layout.js';
import type { Showcase } from './showcase.js';
import { HOME_REQUEST, HOME_SNIPPETS } from './snippets.js';

const DEMO_FORMATS = [
  'hex',
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'hsv',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'cmyk',
  'name',
];

const FAQ: { q: string; a: string }[] = [
  {
    q: 'Is it free?',
    a: 'Yes. There is no signup, no key and no paid tier. The only limit is a per-IP rate limit, and every response tells you where you stand.',
  },
  {
    q: 'Are the colors actually random?',
    a: 'They are sampled in OKLCH and mapped into sRGB, so hues are spread evenly and you do not get a pile of muddy browns. Add a <code>seed</code> and the same seed always gives the same colors.',
  },
  {
    q: 'How do I get the same color again?',
    a: 'Every response includes the seed it used. Send it back as <code>seed</code>. You can also invent your own, for example <code>seed=user-42</code>, to give every record a stable color.',
  },
  {
    q: 'Which formats can it return?',
    a: 'Hex, RGB, RGBA, HSL, HSLA, HWB, HSV, Lab, LCH, OKLab, OKLCH, CMYK and the nearest color name from a list of about 32,000. Use <code>format=all</code> to get every one at once.',
  },
  {
    q: 'Can I call it from the browser?',
    a: 'Yes. CORS is open on every <code>/v1</code> endpoint, so a plain <code>fetch</code> works from any origin.',
  },
  {
    q: 'What is the rate limit?',
    a: 'The default is 60 requests a minute per IP. Responses carry <code>RateLimit-Remaining</code> and <code>RateLimit-Reset</code>, and a 429 carries <code>Retry-After</code>. Ask for up to 100 colors in one call with <code>/v1/colors</code>.',
  },
  {
    q: 'Why OKLCH?',
    a: 'Equal steps in OKLCH look equal to people. That makes it the right space for palettes, gradients and anything where you adjust lightness or chroma on purpose.',
  },
  {
    q: 'Can I run my own?',
    a: 'It is one Hono app with no database. The self-hosting page covers the environment variables and a Vercel deploy.',
  },
];

export function HomePage(props: { data: Showcase; publicUrl: string }) {
  const { data } = props;
  const hero = data.hero;
  return (
    <Layout
      title="Random Color as a Service"
      description="Random colors over HTTP in hex, RGB, HSL, OKLCH and nine other formats. Palettes, gradients, contrast pairs and color names. No API key."
      path="/"
      publicUrl={props.publicUrl}
      current="home"
      scripts={['home.js']}
    >
      <div class="container">
        <section class="hero" aria-labelledby="hero-title">
          <a class="pill" href="/docs/errors-and-limits" data-reveal>
            <span class="dot" />
            Free, no API key
          </a>
          <h1 id="hero-title">
            <span class="hero__line">
              <span data-line>Random colors,</span>
            </span>
            <span class="hero__line">
              <span data-line>served fresh.</span>
            </span>
          </h1>
          <p class="lede" data-reveal>
            One GET request returns a color in hex, RGB, HSL, OKLCH or nine other formats. Palettes,
            gradients and contrast pairs are included.
          </p>
          <div class="cta-row" data-reveal>
            <a class="btn btn--ink" href="/docs/quickstart">
              Read the docs
            </a>
            <a class="btn btn--soft" href="/reference#get-v1-color">
              Open API reference
            </a>
          </div>
        </section>

        <section
          class="demo"
          id="demo"
          data-reveal
          aria-label="Live demo"
          data-endpoint="/v1/color"
        >
          <div
            class="demo__swatch"
            id="demo-swatch"
            data-tone={hero.tone}
            style={`--swatch:${hero.hex};--swatch-ink:${hero.tone === 'light' ? '#000' : '#fff'}`}
          >
            <div class="demo__value" id="demo-value" aria-live="polite">
              {hero.value}
            </div>
            <div class="demo__label">
              <div class="demo__name" id="demo-name">
                {hero.name}
              </div>
              <div class="demo__hex" id="demo-hex">
                {hero.hex}
              </div>
            </div>
          </div>
          <div class="demo__panel">
            <fieldset
              class="chips"
              style="border:0;padding:2px;margin:-2px;min-width:0"
              aria-label="Output format"
            >
              {DEMO_FORMATS.map((f) => (
                <label class="chip">
                  <input type="radio" name="format" value={f} checked={f === 'oklch'} />
                  <span>{f}</span>
                </label>
              ))}
            </fieldset>
            <div class="demo__req">
              <span class="method">GET</span>
              <code id="demo-url">
                /v1/color?format=<b>oklch</b>
              </code>
            </div>
            <div class="copyable">
              <pre class="demo__json" id="demo-json" tabindex={0}>
                <code>{raw(jsonToHtml(hero.json))}</code>
              </pre>
            </div>
            <div class="demo__foot">
              <div class="demo__meta">
                <span class="status status--ok" id="demo-status">
                  200
                </span>
                <span id="demo-ms">live</span>
              </div>
              <button class="btn btn--ink" type="button" id="demo-roll">
                <Icon name="casino" size={22} />
                Roll another
                <kbd>R</kbd>
              </button>
            </div>
          </div>
        </section>

        <section class="section" aria-labelledby="formats-title">
          <div class="section__head">
            <h2 id="formats-title">Thirteen formats, one parameter.</h2>
            <p>
              Ask for oklch, get oklch. Send hex, rgb, a CSS keyword or any of 32,000 color names,
              and it still understands you.
            </p>
          </div>
          <dl class="formats" style="margin:0">
            {data.formats.map((f) => (
              <div
                class={
                  f.format === 'oklch' || f.format === 'name' ? 'format format--wide' : 'format'
                }
              >
                <dt>{f.format}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section class="section" aria-labelledby="bento-title">
          <div class="section__head">
            <h2 id="bento-title">One API for all your colors.</h2>
            <p>Every tile below is a real response from the API, rendered from a fixed seed.</p>
          </div>
          <div class="bento">
            <article class="tile">
              <div class="tile__head">
                <h3>Random colors</h3>
                <p>One or a hundred, filtered by hue, lightness and chroma.</p>
                <a class="tile__link" href="/docs/colors">
                  Read the docs <Icon name="arrow_outward" size={16} />
                </a>
              </div>
              <div class="tile__visual">
                <div class="strip strip--tall">
                  {data.colors.map((hex) => (
                    <i style={`--c:${hex}`} />
                  ))}
                </div>
                <div class="hexes">
                  {data.colors.map((hex) => (
                    <span>{hex}</span>
                  ))}
                </div>
              </div>
            </article>

            <article class="tile">
              <div class="tile__head">
                <h3>Palettes</h3>
                <p>Triadic, analogous, monochrome and more, from any starting color.</p>
                <a class="tile__link" href="/docs/palettes">
                  Read the docs <Icon name="arrow_outward" size={16} />
                </a>
              </div>
              <div class="tile__visual">
                {data.palettes.map((p) => (
                  <div>
                    <div class="strip">
                      {p.hexes.map((hex) => (
                        <i style={`--c:${hex}`} />
                      ))}
                    </div>
                    <div class="strip-label" style="margin-top:4px">
                      <span>{p.type}</span>
                    </div>
                  </div>
                ))}
              </div>
            </article>

            <article class="tile">
              <div class="tile__head">
                <h3>Gradients</h3>
                <p>Linear, radial and conic, interpolated in OKLCH so midpoints stay bright.</p>
                <a class="tile__link" href="/docs/gradients">
                  Read the docs <Icon name="arrow_outward" size={16} />
                </a>
              </div>
              <div class="tile__visual">
                <div class="grads">
                  {data.gradients.map((g) => (
                    <div class="grad" style={`background:${g.fallback};background:${g.main}`} />
                  ))}
                </div>
              </div>
            </article>

            <article class="tile">
              <div class="tile__head">
                <h3>Contrast</h3>
                <p>Accessible pairs on request, with WCAG ratios and APCA scores.</p>
                <a class="tile__link" href="/docs/contrast">
                  Read the docs <Icon name="arrow_outward" size={16} />
                </a>
              </div>
              <div class="tile__visual">
                <div class="pairs">
                  {data.pairs.map((p) => (
                    <div class="pair" style={`--fg:${p.fg};--bg:${p.bg}`}>
                      <b>Aa</b>
                      <small>
                        <em>{p.ratio}:1</em> {p.level}
                      </small>
                    </div>
                  ))}
                </div>
              </div>
            </article>

            <article class="tile">
              <div class="tile__head">
                <h3>Convert and name</h3>
                <p>Any format in, any format out, plus the nearest of 32,000 names.</p>
                <a class="tile__link" href="/docs/convert">
                  Read the docs <Icon name="arrow_outward" size={16} />
                </a>
              </div>
              <div class="tile__visual">
                <div class="io">
                  <div class="io__in">
                    <Icon name="swap_horiz" size={18} />
                    {data.convert.input}
                  </div>
                  <div class="io__out">
                    {data.convert.rows.map((r) => (
                      <div>
                        {r.label} <b>{r.value}</b>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </article>

            <article class="tile">
              <div class="tile__head">
                <h3>Seeds</h3>
                <p>The same seed gives the same color, on any machine, any day.</p>
                <a class="tile__link" href="/docs/seeds-and-caching">
                  Read the docs <Icon name="arrow_outward" size={16} />
                </a>
              </div>
              <div class="tile__visual">
                <span class="seedline">seed={data.seed.seed}</span>
                <div class="same">
                  {['request 1', 'request 2', 'request 3'].map((label) => (
                    <div>
                      <i style={`--c:${data.seed.hex}`} />
                      <span>{label}</span>
                      <span>{data.seed.hex}</span>
                    </div>
                  ))}
                </div>
              </div>
            </article>
          </div>
        </section>

        <section class="section" aria-labelledby="build-title">
          <div class="section__head">
            <h2 id="build-title">From one request to a hundred colors.</h2>
            <p>Ask for green-ish colors in OKLCH. This is the result, from the code on the left.</p>
          </div>
          <div class="build">
            <div class="build__code">
              <div class="tabs" role="tablist" aria-label="Language">
                {HOME_SNIPPETS.map((s, i) => (
                  <button
                    class="tab"
                    type="button"
                    role="tab"
                    id={`tab-${s.id}`}
                    aria-selected={i === 0 ? 'true' : 'false'}
                    aria-controls={`panel-${s.id}`}
                    tabindex={i === 0 ? 0 : -1}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              {HOME_SNIPPETS.map((s, i) => (
                <div
                  class="code"
                  role="tabpanel"
                  id={`panel-${s.id}`}
                  aria-labelledby={`tab-${s.id}`}
                  hidden={i !== 0}
                >
                  {raw(
                    (SNIPPET_HTML[s.id] ?? '').replaceAll(
                      'https://your-host',
                      props.publicUrl.replace(/\/$/, ''),
                    ),
                  )}
                </div>
              ))}
            </div>
            <div class="build__mosaic">
              <div
                class="mosaic"
                role="img"
                aria-label="One hundred green colors returned by the request"
              >
                {data.mosaic.map((hex) => (
                  <i style={`--c:${hex}`} />
                ))}
              </div>
              <div class="build__caption">
                <span>{data.mosaic.length} colors</span>
                <span>{HOME_REQUEST.split('&seed')[0]}</span>
              </div>
            </div>
          </div>
        </section>

        <section class="section" aria-labelledby="less-title">
          <div class="section__head">
            <h2 id="less-title">Less setup. More colors.</h2>
          </div>
          <div class="features">
            <div class="feature">
              <span class="feature__icon">
                <Icon name="key_off" size={26} />
              </span>
              <h3>No keys, no signup</h3>
              <p>Send a GET request. That is the whole onboarding.</p>
            </div>
            <div class="feature">
              <span class="feature__icon">
                <Icon name="casino" size={26} />
              </span>
              <h3>Repeatable on demand</h3>
              <p>Every response includes its seed. Send it back to get the same colors again.</p>
            </div>
            <div class="feature">
              <span class="feature__icon">
                <Icon name="speed" size={26} />
              </span>
              <h3>Easy on your cache</h3>
              <p>
                Seeded and conversion responses are cacheable, so a CDN can do most of the work.
              </p>
            </div>
          </div>
        </section>

        <section class="section" aria-labelledby="faq-title">
          <div class="section__head">
            <h2 id="faq-title">Frequently asked questions.</h2>
          </div>
          <div class="faq">
            {FAQ.map((item) => (
              <details>
                <summary>
                  {item.q}
                  <Icon name="keyboard_arrow_down" size={24} />
                </summary>
                <div class="faq__a">
                  <div>{raw(item.a)}</div>
                </div>
              </details>
            ))}
          </div>
        </section>

        <section class="closer" aria-labelledby="closer-title">
          <h2 id="closer-title">Make something colorful.</h2>
          <p>Your next gradient, avatar fallback or chart palette is one request away.</p>
          <div class="cta-row">
            <a class="btn btn--paper" href="/docs/quickstart">
              Read the docs
            </a>
            <a class="btn btn--outline" href="/reference#get-v1-color">
              Open API reference
            </a>
          </div>
        </section>
      </div>
    </Layout>
  );
}

export function NotFoundPage(props: { publicUrl: string }) {
  return (
    <Layout
      title="Page not found"
      description="This page does not exist."
      path="/404"
      publicUrl={props.publicUrl}
      noindex
    >
      <div class="container lost">
        <h1>No such page.</h1>
        <p>
          Whatever color you were looking for, it is not here. The docs and the API reference are.
        </p>
        <div class="cta-row">
          <a class="btn btn--ink" href="/">
            Back home
          </a>
          <a class="btn btn--soft" href="/docs/quickstart">
            Read the docs
          </a>
        </div>
      </div>
    </Layout>
  );
}
