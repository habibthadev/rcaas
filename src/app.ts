import { OpenAPIHono } from '@hono/zod-openapi';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { AppError, errorBody } from './errors.js';
import { getEnv } from './env.js';
import { createLimiter, rateLimit, type Limiter } from './middleware/rate-limit.js';
import { requestContext } from './middleware/request-context.js';
import { api } from './routes/api.js';
import { captureError, initSentry } from './sentry.js';
import type { AppEnv } from './types.js';
import { notFoundPage, registerPages } from './web/pages.js';

export interface AppDeps {
  limiter?: Limiter;
  trustProxy?: boolean;
}

export function createApp(deps: AppDeps = {}): OpenAPIHono<AppEnv> {
  const env = getEnv();
  initSentry(env);

  const app = new OpenAPIHono<AppEnv>();

  // Order matters: compression first so it wraps every response below, then context so
  // everything is traceable, then headers, CORS, and the limiter before any route code runs.
  // Validation lives on the routes, after the limiter. (Hono runs middleware in registration
  // order, so a route registered before compress() would never be compressed.)
  app.use(compress());
  app.use('*', requestContext);
  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        styleSrcAttr: ["'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
      referrerPolicy: 'strict-origin-when-cross-origin',
      permissionsPolicy: { camera: [], microphone: [], geolocation: [], payment: [] },
      strictTransportSecurity: 'max-age=63072000; includeSubDomains',
    }),
  );
  app.use(
    '/v1/*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'OPTIONS'],
      exposeHeaders: [
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'Retry-After',
        'X-Request-Id',
      ],
      maxAge: 86400,
    }),
  );
  app.use('/openapi.json', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'] }));
  app.use(
    '/v1/*',
    rateLimit(deps.limiter ?? createLimiter(env), deps.trustProxy ?? env.TRUST_PROXY),
  );

  app.get('/health', (c) => c.json({ status: 'ok' }));
  app.route('/', api);

  const docConfig = {
    openapi: '3.1.0',
    info: {
      title: 'Random Color as a Service',
      version: '1.0.0',
      description:
        'Random colors in every format, over HTTP. Palettes, gradients, contrast pairs, conversion and color names. No keys. Rate limited per IP.',
    },
    servers: [{ url: env.PUBLIC_URL }],
    tags: [
      { name: 'Colors', description: 'Random colors' },
      { name: 'Palettes', description: 'Harmonies and random palettes' },
      { name: 'Gradients', description: 'Random gradients as CSS' },
      { name: 'Accessibility', description: 'Contrast pairs and checks' },
      { name: 'Conversion', description: 'Convert and name colors' },
    ],
  };
  app.doc31('/openapi.json', docConfig);

  registerPages(app, app.getOpenAPI31Document(docConfig));

  app.notFound(async (c) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith('/v1/') || path === '/openapi.json') {
      return c.json(
        errorBody('not_found', 'No such endpoint. Try /v1/color.', c.get('requestId')),
        404,
      );
    }
    return c.html(await notFoundPage(), 404);
  });

  app.onError((error, c) => {
    const requestId = c.get('requestId');
    if (error instanceof AppError) {
      return c.json(errorBody(error.code, error.message, requestId, error.details), error.status);
    }
    c.get('log').error({ err: error }, 'unhandled error');
    captureError(error, { requestId, method: c.req.method, path: new URL(c.req.url).pathname });
    return c.json(
      errorBody(
        'internal_error',
        'Something broke on our side. Try again, and quote the request id if it persists.',
        requestId,
      ),
      500,
    );
  });

  return app;
}
