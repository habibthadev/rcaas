import { raw } from 'hono/html';
import { jsonToHtml } from '../lib/json-html.js';
import { DEMO_FORMATS, FAQ } from './home-content.js';
import { BentoSection, BuildSection } from './home-sections.js';
import { Icon, Layout } from './layout.js';
import type { Showcase } from './showcase.js';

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
        <BentoSection data={data} />

        <BuildSection data={data} publicUrl={props.publicUrl} />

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
