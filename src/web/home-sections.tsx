import { raw } from 'hono/html';
import { SNIPPET_HTML } from '../generated/snippets.js';
import { Icon } from './layout.js';
import type { Showcase } from './showcase.js';
import { HOME_REQUEST, HOME_SNIPPETS } from './snippets.js';

/** "One API for all your colors": six tiles, each a real seeded API response. */
export function BentoSection(props: { data: Showcase }) {
  const { data } = props;
  return (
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
  );
}

/** "From one request to a hundred colors": language tabs next to the resulting mosaic. */
export function BuildSection(props: { data: Showcase; publicUrl: string }) {
  const { data, publicUrl } = props;
  const host = publicUrl.replace(/\/$/, '');
  return (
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
              {raw((SNIPPET_HTML[s.id] ?? '').replaceAll('https://your-host', host))}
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
  );
}
