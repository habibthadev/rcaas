import { OpenAPIHono } from '@hono/zod-openapi';
import { errorBody } from '../errors.js';
import type { AppEnv } from '../types.js';
import { issuesToDetails } from './helpers.js';
import { registerGenerationRoutes } from './generate-routes.js';
import { registerLookupRoutes } from './lookup-routes.js';

/**
 * The public API app. Route definitions and handlers live in ./generate-routes.ts and
 * ./lookup-routes.ts; shared helpers in ./helpers.ts.
 */
export const api = new OpenAPIHono<AppEnv>({
  defaultHook: (result, c) => {
    if (!result.success) {
      const details = issuesToDetails(result.error.issues);
      const first = details[0];
      const message = first
        ? `${first.param}: ${first.message}`
        : 'Query parameters did not validate.';
      return c.json(errorBody('invalid_query', message, c.get('requestId'), details), 400);
    }
    return undefined;
  },
});

registerGenerationRoutes(api);
registerLookupRoutes(api);
