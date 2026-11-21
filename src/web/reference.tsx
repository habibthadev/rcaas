import { raw } from 'hono/html';
import { jsonToHtml } from '../lib/json-html.js';
import { Icon, Layout } from './layout.js';
import type { OperationModel, ParamModel } from './spec.js';

export const EXAMPLE_URLS: Record<string, string> = {
  '/v1/color': '/v1/color?format=oklch&seed=hello',
  '/v1/colors': '/v1/colors?count=3&format=hex&seed=hello',
  '/v1/palette': '/v1/palette?type=triadic&base=%23ff8800&format=hex',
  '/v1/gradient': '/v1/gradient?type=linear&stops=3&seed=sunrise',
  '/v1/contrast': '/v1/contrast?fg=%23141414&bg=white',
  '/v1/convert': '/v1/convert?color=darkorange&format=oklch',
  '/v1/names': '/v1/names?color=%23ff8800&limit=3',
};

function ParamField(props: { op: OperationModel; param: ParamModel }) {
  const { param } = props;
  const id = `${props.op.id}--${param.name}`;
  const placeholder =
    param.defaultValue !== undefined ? `default: ${param.defaultValue}` : (param.example ?? '');
  return (
    <div class="param">
      <label class="param__label" for={id}>
        <span class="param__name">{param.name}</span>
        <span class="param__type">{param.typeLabel}</span>
        {param.required ? <span class="param__req">required</span> : null}
      </label>
      {param.kind === 'enum' ? (
        <select class="field" id={id} name={param.name}>
          <option value="">
            {param.defaultValue !== undefined ? `default (${param.defaultValue})` : 'not set'}
          </option>
          {param.options.map((o) => (
            <option value={o} selected={param.required && o === param.example}>
              {o}
            </option>
          ))}
        </select>
      ) : (
        <input
          class="field"
          id={id}
          name={param.name}
          type={param.kind === 'number' ? 'number' : 'text'}
          step={param.kind === 'number' ? 'any' : undefined}
          min={param.min}
          max={param.max}
          placeholder={placeholder}
          required={param.required}
          autocomplete="off"
          spellcheck={false}
          value={param.required ? param.example : undefined}
        />
      )}
      {param.description ? <p class="param__help">{raw(inlineCode(param.description))}</p> : null}
    </div>
  );
}

const escape = (s: string): string =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const inlineCode = (s: string): string => escape(s).replace(/`([^`]+)`/g, '<code>$1</code>');

function Operation(props: { op: OperationModel; example: unknown }) {
  const { op } = props;
  const basic = op.params.filter((p) => !p.advanced);
  const advanced = op.params.filter((p) => p.advanced);
  const exampleUrl = EXAMPLE_URLS[op.path] ?? op.path;
  return (
    <section class="op" id={op.id} data-path={op.path} data-example={exampleUrl}>
      <header class="op__head">
        <div class="op__route">
          <span class="method">GET</span>
          <span>{op.path}</span>
        </div>
        <h2>{op.summary}</h2>
        <p>{raw(inlineCode(op.description))}</p>
      </header>
      <div class="op__body">
        <form class="panel" novalidate data-form>
          <div class="panel__title">Parameters</div>
          {basic.length === 0 && advanced.length === 0 ? (
            <p class="param__help">No parameters.</p>
          ) : null}
          <div class="params">
            {basic.map((param) => (
              <ParamField op={op} param={param} />
            ))}
          </div>
          {advanced.length > 0 ? (
            <details class="params-more">
              <summary>
                Filters
                <Icon name="keyboard_arrow_down" size={20} />
              </summary>
              <div class="params">
                {advanced.map((param) => (
                  <ParamField op={op} param={param} />
                ))}
              </div>
            </details>
          ) : null}
          <div class="params__actions">
            <button class="btn btn--ink btn--sm" type="submit">
              <Icon name="play_arrow" size={20} />
              <span>Send request</span>
            </button>
            <button class="btn btn--soft btn--sm" type="reset">
              Reset
            </button>
          </div>
        </form>
        <div class="op__right">
          <div class="panel">
            <div class="panel__title">Request</div>
            <div class="reqline">
              <span class="method">GET</span>
              <code data-url>{exampleUrl}</code>
            </div>
            <div class="tabs" role="tablist" aria-label="Language">
              {['curl', 'JavaScript', 'Python', 'Go'].map((label, i) => (
                <button
                  class="tab"
                  type="button"
                  role="tab"
                  data-lang={label}
                  aria-selected={i === 0 ? 'true' : 'false'}
                  tabindex={i === 0 ? 0 : -1}
                >
                  {label}
                </button>
              ))}
            </div>
            <div class="snippet">
              <pre>
                <code data-snippet></code>
              </pre>
            </div>
          </div>
          <div class="panel result" data-result aria-live="polite">
            <div class="panel__title">Response</div>
            <div class="result__meta" data-meta>
              <span class="status status--ok">200</span>
              <span class="result__tag" data-note>
                example: {exampleUrl}
              </span>
            </div>
            <div class="result__swatches" data-swatches></div>
            <div class="copyable">
              <pre class="result__body" tabindex={0}>
                <code data-body>{raw(jsonToHtml(props.example))}</code>
              </pre>
            </div>
            <details class="result__headers" hidden data-headers-wrap>
              <summary>Response headers</summary>
              <pre>
                <code data-headers></code>
              </pre>
            </details>
          </div>
        </div>
      </div>
    </section>
  );
}

export function ReferencePage(props: {
  operations: OperationModel[];
  examples: Record<string, unknown>;
  publicUrl: string;
}) {
  const tags = [...new Set(props.operations.map((o) => o.tag))];
  const base = props.publicUrl.replace(/\/$/, '');
  return (
    <Layout
      title="API reference"
      description="Every endpoint, every parameter, with a live request panel. Send real requests from the page."
      path="/reference"
      publicUrl={props.publicUrl}
      current="reference"
      scripts={['reference.js']}
    >
      <div class="container">
        <div class="ref__intro">
          <h1>API reference</h1>
          <p>
            Fill in the parameters, send a real request and see the response with its headers. This
            page is generated from the same OpenAPI document the API publishes.
          </p>
          <div class="ref__base">
            <span class="base-url">
              <code id="base-url">{base}</code>
              <button class="copy" type="button" data-copy-text={base} aria-label="Copy base URL">
                <Icon name="content_copy" size={16} />
                Copy
              </button>
            </span>
            <a class="btn btn--soft btn--sm" href="/openapi.json">
              <Icon name="data_object" size={18} />
              OpenAPI JSON
            </a>
          </div>
        </div>
        <div class="ref">
          <aside class="ref__side" aria-label="Endpoints">
            <details class="docs__menu">
              <summary>
                Endpoints
                <Icon name="keyboard_arrow_down" size={22} />
              </summary>
              <div>
                {tags.map((tag) => (
                  <div class="nav-group">
                    <h2>{tag}</h2>
                    {props.operations
                      .filter((o) => o.tag === tag)
                      .map((o) => (
                        <a class="nav-item" href={`#${o.id}`} data-spy={o.id}>
                          <span class="method">GET</span>
                          <span>{o.path}</span>
                        </a>
                      ))}
                  </div>
                ))}
              </div>
            </details>
          </aside>
          <div class="ref__main">
            {props.operations.map((op) => (
              <Operation op={op} example={props.examples[op.path]} />
            ))}
          </div>
        </div>
      </div>
    </Layout>
  );
}
