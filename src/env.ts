import { z } from 'zod';

const blankToUndefined = (value: unknown): unknown => (value === '' ? undefined : value);

const booleanString = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    PUBLIC_URL: z.url().default('http://localhost:3000'),
    UPSTASH_REDIS_REST_URL: z.preprocess(blankToUndefined, z.url().optional()),
    UPSTASH_REDIS_REST_TOKEN: z.preprocess(blankToUndefined, z.string().min(1).optional()),
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(60),
    TRUST_PROXY: z.preprocess(blankToUndefined, booleanString.optional()),
    SENTRY_DSN: z.preprocess(blankToUndefined, z.url().optional()),
    /** Optional. Raises the GitHub API limit for the star count from 60 to 5000 an hour. */
    GITHUB_TOKEN: z.preprocess(blankToUndefined, z.string().min(1).optional()),
    VERCEL: z.preprocess(blankToUndefined, z.string().optional()),
  })
  .superRefine((value, ctx) => {
    const hasUrl = value.UPSTASH_REDIS_REST_URL !== undefined;
    const hasToken = value.UPSTASH_REDIS_REST_TOKEN !== undefined;
    if (hasUrl !== hasToken) {
      ctx.addIssue({
        code: 'custom',
        message: 'UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together',
        path: ['UPSTASH_REDIS_REST_URL'],
      });
    }
    if (value.NODE_ENV === 'production' && !(hasUrl && hasToken)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Production requires Upstash credentials. An in-memory limiter does not work across serverless instances.',
        path: ['UPSTASH_REDIS_REST_URL'],
      });
    }
  })
  .transform((value) => ({
    ...value,
    /** Vercel overwrites X-Forwarded-For, so it is safe to trust there and nowhere by default. */
    TRUST_PROXY: value.TRUST_PROXY ?? value.VERCEL !== undefined,
  }));

export type Env = z.infer<typeof schema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join('\n')}`);
  }
  return result.data;
}

let cached: Env | undefined;

/** Parsed once, at first use, so tests can build their own with parseEnv. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
