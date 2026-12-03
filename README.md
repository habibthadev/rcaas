# Random Color as a Service

Random colors over HTTP. One Hono app (Node runtime, Vercel-targeted) serving the API, a landing page, MDX docs and a live API reference.

## Run it

```bash
pnpm install
pnpm build:assets   # fonts, icons, MDX docs, highlighted snippets, CSS and JS bundles
pnpm dev            # builds assets, then serves http://localhost:3000 (rerun build:assets after editing CSS, client JS or docs)
```

`pnpm dev` runs `build:assets` for you. `start` and `test` need it run once on a fresh clone, because it generates `src/generated/` and `public/assets/` (both gitignored).

## Endpoints

| Route          | What it does                                                   |
| -------------- | -------------------------------------------------------------- |
| `/v1/color`    | One random color                                               |
| `/v1/colors`   | Up to 100 colors, with hue, lightness and chroma filters       |
| `/v1/palette`  | Random, analogous, complementary, triadic, monochrome and more |
| `/v1/gradient` | Linear, radial and conic CSS gradients                         |
| `/v1/contrast` | WCAG ratio and APCA Lc, or a random pair that passes a level   |
| `/v1/convert`  | Parse nearly any color notation and return every format        |
| `/v1/names`    | Nearest names from about 32,000 entries                        |

Every response includes `meta.seed`. Send it back as `seed` to replay. Add `quip=true` for a deadpan one-liner.

The OpenAPI 3.1 document is at `/openapi.json`; the reference page is generated from it.

## For agents

- `/llms.txt` is an index of endpoints and docs. `/llms-full.txt` is the whole manual in one file.
- Every docs page has a markdown twin: `/docs/quickstart.md`, or send `Accept: text/markdown` to the normal URL. Examples in it are real responses from the handlers.
- `/openapi.json` is the contract. Errors carry `code`, `message`, per-parameter `details` and a `requestId`.

## State machines

Stateful behavior is explicit, not a pile of flags:

- Demo and reference sender (`src/client/home.ts`, `reference.ts`): `idle | loading or sending | ok | failed | limited`. A 429 locks the button until `Retry-After` passes.
- Entrance motion (`boot.ts`, `home.ts`): `html[data-motion]` is `pending | playing | done`, with a 3 second failsafe.
- Rate limiter (`src/middleware/rate-limit.ts`): a circuit breaker, `closed | open | half-open`, so a Redis outage costs one timeout per cooldown, not one per request.
- Menu, copy buttons, tabs and scroll spy share one implementation each (`src/client/dom.ts`).

## Environment

See `.env.example`. Validated with Zod at startup.

| Variable                            | Notes                                                                |
| ----------------------------------- | -------------------------------------------------------------------- |
| `PUBLIC_URL`                        | Used in docs, code samples and canonical URLs                        |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | Required in production. In dev and test an in-memory limiter is used |
| `RATE_LIMIT_PER_MINUTE`             | Default 60 per IP, sliding window                                    |
| `TRUST_PROXY`                       | Read `X-Forwarded-For`. Defaults to true on Vercel, false elsewhere  |
| `SENTRY_DSN`, `LOG_LEVEL`, `PORT`   | Optional                                                             |

Set `TRUST_PROXY` to true only behind a proxy you control. If it is wrong, every client shares one rate-limit bucket or can spoof their own IP.

The limiter fails open if Redis is unreachable (logged and sent to Sentry). That keeps the API up, but means limits are not enforced during a Redis outage.

## Deploy to Vercel

`src/vercel.ts` is the Vercel entry: `pnpm build:vercel` bundles it and every `.ts`/`.tsx` module behind it into a single `api/index.js` that exports the app through `@hono/vercel` (Vercel's own file tracer can't follow `.js` imports that resolve to `.tsx` files). `vercel.json` rewrites all paths to it, and `public/` is served statically. The build command runs `build:assets` then `build:vercel`; set the environment variables above.

`api/index.js` is committed, not just generated: a gitignored bundle was never picked up by Vercel's function detection and every route served 404. The pre-commit hook regenerates it whenever `src/` changes.

## Production checklist

1. Set `PUBLIC_URL` to the real origin (canonical URLs, OpenAPI servers, social image and sitemap all use it).
2. Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Production refuses to boot without them.
3. Leave `TRUST_PROXY` unset on Vercel (it defaults to true there). Set it explicitly anywhere else.
4. Optional: `SENTRY_DSN` for errors, `GITHUB_TOKEN` to raise the GitHub API limit used for the star count. Without a token the count refreshes hourly and the page renders fine if GitHub is unreachable.
5. After the first deploy, check: `/health`, `/v1/color`, `/llms.txt`, a `Cache-Control: immutable` header on a file under `/assets`, and the link preview (`/og.png`, regenerate from `scripts/og.html` if the branding changes).

If Redis goes down the API stays up: requests are allowed, the first three failures are logged and sent to Sentry, then a circuit breaker skips Redis for ten seconds at a time so responses stay fast.

## Quality gates

`pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm test` run in CI (`.github/workflows/ci.yml`). Husky runs typecheck, lint and format check before each commit (`pnpm prepare` installs the hook inside a git repo). TypeScript is pinned to 6.x until typescript-eslint supports 7.
