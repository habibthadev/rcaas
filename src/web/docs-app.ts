import { OpenAPIHono } from '@hono/zod-openapi';
import { pino } from 'pino';
import { AppError, errorBody } from '../errors.js';
import { api } from '../routes/api.js';
import type { AppEnv } from '../types.js';

const silent = pino({ level: 'silent' });

/**
 * The real API handlers with none of the platform middleware. Docs and the reference page call it to
 * produce example responses, so every example on the site is the API's actual output.
 */
export const docsApp = new OpenAPIHono<AppEnv>();
docsApp.use('*', async (c, next) => {
  c.set('requestId', '4f1c9a62-7d0e-4b8a-9c53-2e6f0a8d1b37');
  c.set('log', silent);
  await next();
});
docsApp.route('/', api);
docsApp.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json(
      errorBody(error.code, error.message, c.get('requestId'), error.details),
      error.status,
    );
  }
  throw error;
});

export async function exampleResponse(url: string): Promise<{ status: number; json: unknown }> {
  const res = await docsApp.request(url);
  return { status: res.status, json: await res.json() };
}
