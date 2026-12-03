// src/vercel.ts
import "dotenv/config";
import { handle } from "@hono/vercel";

// src/app.ts
import { OpenAPIHono as OpenAPIHono3 } from "@hono/zod-openapi";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";

// src/errors.ts
var AppError = class extends Error {
  constructor(status, code, message, details = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.name = "AppError";
  }
  status;
  code;
  details;
};
function errorBody(code, message, requestId, details = []) {
  return { error: { code, message, details, requestId } };
}

// src/env.ts
import { z } from "zod";
var blankToUndefined = (value) => value === "" ? void 0 : value;
var booleanString = z.enum(["true", "false"]).transform((v) => v === "true");
var schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3e3),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  PUBLIC_URL: z.url().default("http://localhost:3000"),
  UPSTASH_REDIS_REST_URL: z.preprocess(blankToUndefined, z.url().optional()),
  UPSTASH_REDIS_REST_TOKEN: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(1e5).default(60),
  TRUST_PROXY: z.preprocess(blankToUndefined, booleanString.optional()),
  SENTRY_DSN: z.preprocess(blankToUndefined, z.url().optional()),
  /** Optional. Raises the GitHub API limit for the star count from 60 to 5000 an hour. */
  GITHUB_TOKEN: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  VERCEL: z.preprocess(blankToUndefined, z.string().optional())
}).superRefine((value, ctx) => {
  const hasUrl = value.UPSTASH_REDIS_REST_URL !== void 0;
  const hasToken = value.UPSTASH_REDIS_REST_TOKEN !== void 0;
  if (hasUrl !== hasToken) {
    ctx.addIssue({
      code: "custom",
      message: "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together",
      path: ["UPSTASH_REDIS_REST_URL"]
    });
  }
  if (value.NODE_ENV === "production" && !(hasUrl && hasToken)) {
    ctx.addIssue({
      code: "custom",
      message: "Production requires Upstash credentials. An in-memory limiter does not work across serverless instances.",
      path: ["UPSTASH_REDIS_REST_URL"]
    });
  }
}).transform((value) => ({
  ...value,
  /** Vercel overwrites X-Forwarded-For, so it is safe to trust there and nowhere by default. */
  TRUST_PROXY: value.TRUST_PROXY ?? value.VERCEL !== void 0
}));
function parseEnv(source) {
  const result = schema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment:
${lines.join("\n")}`);
  }
  return result.data;
}
var cached;
function getEnv() {
  cached ??= parseEnv(process.env);
  return cached;
}

// src/middleware/rate-limit.ts
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createMiddleware } from "hono/factory";

// src/sentry.ts
import * as Sentry from "@sentry/node";
var enabled = false;
function initSentry(env) {
  if (!env.SENTRY_DSN || enabled) return;
  Sentry.init({ dsn: env.SENTRY_DSN, environment: env.NODE_ENV, tracesSampleRate: 0 });
  enabled = true;
}
function captureError(error, context = {}) {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    if (context.requestId) scope.setTag("requestId", context.requestId);
    scope.setContext("request", { method: context.method, path: context.path });
    Sentry.captureException(error);
  });
}

// src/middleware/rate-limit.ts
function createMemoryLimiter(limit, windowMs = 6e4, now = Date.now) {
  const windows = /* @__PURE__ */ new Map();
  return {
    check(key) {
      const t = now();
      if (windows.size > 1e4) {
        for (const [k, w2] of windows) if (w2.resetAt <= t) windows.delete(k);
      }
      let w = windows.get(key);
      if (!w || w.resetAt <= t) {
        w = { count: 0, resetAt: t + windowMs };
        windows.set(key, w);
      }
      w.count += 1;
      return Promise.resolve({
        success: w.count <= limit,
        limit,
        remaining: Math.max(0, limit - w.count),
        resetAt: w.resetAt
      });
    }
  };
}
function createUpstashLimiter(url, token, limit) {
  const ratelimit = new Ratelimit({
    redis: new Redis({ url, token }),
    limiter: Ratelimit.slidingWindow(limit, "1 m"),
    prefix: "rcaas:rl",
    timeout: 800
  });
  return {
    async check(key) {
      const r = await ratelimit.limit(key);
      if (r.reason === "timeout") throw new Error("Upstash rate limit check timed out");
      return { success: r.success, limit: r.limit, remaining: r.remaining, resetAt: r.reset };
    }
  };
}
var LimiterOpenError = class extends Error {
  constructor() {
    super("rate limiter circuit is open");
    this.name = "LimiterOpenError";
  }
};
function withBreaker(inner, options = {}) {
  const threshold = options.threshold ?? 3;
  const cooldownMs = options.cooldownMs ?? 1e4;
  const now = options.now ?? Date.now;
  let state = "closed";
  let failures = 0;
  let reopenAt = 0;
  return {
    async check(key) {
      if (state === "open" && now() >= reopenAt) state = "half-open";
      else if (state === "open" || state === "half-open") {
        if (state === "open" || reopenAt === Infinity) throw new LimiterOpenError();
      }
      const probing = state === "half-open";
      if (probing) reopenAt = Infinity;
      try {
        const result = await inner.check(key);
        state = "closed";
        failures = 0;
        return result;
      } catch (error) {
        failures += 1;
        if (probing || failures >= threshold) {
          state = "open";
          reopenAt = now() + cooldownMs;
        }
        throw error;
      }
    }
  };
}
function createLimiter(env) {
  if (env.UPSTASH_REDIS_REST_URL !== void 0 && env.UPSTASH_REDIS_REST_TOKEN !== void 0) {
    return withBreaker(
      createUpstashLimiter(
        env.UPSTASH_REDIS_REST_URL,
        env.UPSTASH_REDIS_REST_TOKEN,
        env.RATE_LIMIT_PER_MINUTE
      )
    );
  }
  return createMemoryLimiter(env.RATE_LIMIT_PER_MINUTE);
}
function clientIp(c, trustProxy) {
  if (trustProxy) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}
function rateLimit(limiter, trustProxy) {
  return createMiddleware(async (c, next) => {
    let result;
    try {
      result = await limiter.check(clientIp(c, trustProxy));
    } catch (error) {
      if (error instanceof LimiterOpenError) {
        c.get("log").debug("rate limiter circuit open, failing open");
      } else {
        c.get("log").error({ err: error }, "rate limiter unavailable, failing open");
        captureError(error, {
          requestId: c.get("requestId"),
          method: c.req.method,
          path: c.req.path
        });
      }
      await next();
      return;
    }
    const resetSeconds = Math.max(0, Math.ceil((result.resetAt - Date.now()) / 1e3));
    c.header("RateLimit-Limit", String(result.limit));
    c.header("RateLimit-Remaining", String(result.remaining));
    c.header("RateLimit-Reset", String(resetSeconds));
    if (!result.success) {
      c.header("Retry-After", String(Math.max(1, resetSeconds)));
      throw new AppError(
        429,
        "rate_limited",
        `Slow down. That is ${result.limit} colors a minute. Try again in ${Math.max(1, resetSeconds)} seconds.`
      );
    }
    await next();
  });
}

// src/middleware/request-context.ts
import { createMiddleware as createMiddleware2 } from "hono/factory";

// src/logger.ts
import { pino } from "pino";
var instance;
function getLogger() {
  if (instance) return instance;
  const env = getEnv();
  instance = pino({
    level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL,
    base: { service: "rcaas" },
    redact: ["req.headers.authorization", "req.headers.cookie"],
    ...env.NODE_ENV === "development" ? { transport: { target: "pino-pretty", options: { colorize: true } } } : {}
  });
  return instance;
}

// src/middleware/request-context.ts
var SAFE_ID = /^[\w-]{8,64}$/;
var requestContext = createMiddleware2(async (c, next) => {
  const incoming = c.req.header("x-request-id");
  const requestId = incoming !== void 0 && SAFE_ID.test(incoming) ? incoming : crypto.randomUUID();
  const log = getLogger().child({ requestId });
  c.set("requestId", requestId);
  c.set("log", log);
  c.header("x-request-id", requestId);
  const start = performance.now();
  await next();
  log.info(
    {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - start)
    },
    "request"
  );
});

// src/routes/api.ts
import { OpenAPIHono } from "@hono/zod-openapi";

// src/lib/color/generate.ts
import { displayable as displayable2 } from "culori";

// src/lib/color/model.ts
import { clampChroma, converter, displayable } from "culori";
var toRgb = converter("rgb");
var toHsl = converter("hsl");
var toHwb = converter("hwb");
var toLab = converter("lab");
var toLch = converter("lch");
var toOklab = converter("oklab");
var toOklch = converter("oklch");
var CSS_FORMATS = [
  "hex",
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "hwb",
  "hsv",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "cmyk"
];
var FORMATS = [...CSS_FORMATS, "name"];
var clamp = (n, min, max) => Math.min(max, Math.max(min, n));
var byte = (n) => Math.round(clamp(n, 0, 1) * 255);
function round(n, digits) {
  const v = Number(n.toFixed(digits));
  return Object.is(v, -0) ? 0 : v;
}
function srgb8FromColor(color) {
  const safe = displayable(color) ? color : clampChroma(color, "oklch");
  const rgb = toRgb(safe);
  return {
    r: byte(rgb.r),
    g: byte(rgb.g),
    b: byte(rgb.b),
    a: round(clamp(rgb.alpha ?? 1, 0, 1), 3)
  };
}
function srgb8FromOklch(color, alpha2 = 1) {
  return srgb8FromColor({ mode: "oklch", l: color.l, c: color.c, h: color.h, alpha: alpha2 });
}
function toOklch3(s) {
  const o = toOklch(culoriRgb(s));
  return { l: o.l, c: o.c, h: o.h ?? 0 };
}
function culoriRgb(s) {
  return { mode: "rgb", r: s.r / 255, g: s.g / 255, b: s.b / 255, alpha: s.a };
}
function toHex(s) {
  const part = (n) => n.toString(16).padStart(2, "0");
  const base = `#${part(s.r)}${part(s.g)}${part(s.b)}`;
  return s.a < 1 ? `${base}${part(Math.round(s.a * 255))}` : base;
}
function channelsOf(s) {
  const rgb = culoriRgb(s);
  const hsl = toHsl(rgb);
  const hwb = toHwb(rgb);
  const lab = toLab(rgb);
  const lch = toLch(rgb);
  const oklab = toOklab(rgb);
  const oklch = toOklch(rgb);
  const r = s.r / 255;
  const g = s.g / 255;
  const b = s.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const k = 1 - max;
  const cmyk = max === 0 ? { c: 0, m: 0, y: 0, k: 100 } : {
    c: round((1 - r - k) / (1 - k) * 100, 0),
    m: round((1 - g - k) / (1 - k) * 100, 0),
    y: round((1 - b - k) / (1 - k) * 100, 0),
    k: round(k * 100, 0)
  };
  return {
    rgb: { r: s.r, g: s.g, b: s.b },
    hsl: { h: round(hsl.h ?? 0, 0), s: round(hsl.s * 100, 0), l: round(hsl.l * 100, 0) },
    hwb: { h: round(hwb.h ?? 0, 0), w: round(hwb.w * 100, 0), b: round(hwb.b * 100, 0) },
    hsv: {
      h: round(hsl.h ?? 0, 0),
      s: round(max === 0 ? 0 : (max - min) / max * 100, 0),
      v: round(max * 100, 0)
    },
    lab: { l: round(lab.l, 1), a: round(lab.a, 1), b: round(lab.b, 1) },
    lch: { l: round(lch.l, 1), c: round(lch.c, 1), h: round(lch.h ?? 0, 1) },
    oklab: { l: round(oklab.l, 3), a: round(oklab.a, 3), b: round(oklab.b, 3) },
    oklch: { l: round(oklch.l, 3), c: round(oklch.c, 3), h: round(oklch.h ?? 0, 1) },
    cmyk
  };
}
function cssString(s, channels2, format2) {
  const alpha2 = s.a < 1 ? ` / ${round(s.a, 2)}` : "";
  const { rgb, hsl, hwb, hsv, lab, lch, oklab, oklch, cmyk } = channels2;
  switch (format2) {
    case "hex":
      return toHex(s);
    case "rgb":
      return `rgb(${rgb.r} ${rgb.g} ${rgb.b}${alpha2})`;
    case "rgba":
      return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${round(s.a, 2)})`;
    case "hsl":
      return `hsl(${hsl.h} ${hsl.s}% ${hsl.l}%${alpha2})`;
    case "hsla":
      return `hsla(${hsl.h}, ${hsl.s}%, ${hsl.l}%, ${round(s.a, 2)})`;
    case "hwb":
      return `hwb(${hwb.h} ${hwb.w}% ${hwb.b}%${alpha2})`;
    case "hsv":
      return `hsv(${hsv.h} ${hsv.s}% ${hsv.v}%${alpha2})`;
    case "lab":
      return `lab(${lab.l} ${lab.a} ${lab.b}${alpha2})`;
    case "lch":
      return `lch(${lch.l} ${lch.c} ${lch.h}${alpha2})`;
    case "oklab":
      return `oklab(${oklab.l} ${oklab.a} ${oklab.b}${alpha2})`;
    case "oklch":
      return `oklch(${oklch.l} ${oklch.c} ${oklch.h}${alpha2})`;
    case "cmyk":
      return `cmyk(${cmyk.c}% ${cmyk.m}% ${cmyk.y}% ${cmyk.k}%)`;
  }
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}

// src/lib/color/generate.ts
var DEFAULT_CONSTRAINTS = {
  hueMin: 0,
  hueMax: 360,
  lightnessMin: 0.25,
  lightnessMax: 0.93,
  chromaMin: 0.02,
  chromaMax: 0.4
};
function maxChroma(l, h) {
  let lo = 0;
  let hi = 0.4;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (displayable2({ mode: "oklch", l, c: mid, h })) lo = mid;
    else hi = mid;
  }
  return lo;
}
function pickHue(rng, min, max) {
  const span = min <= max ? max - min : 360 - min + max;
  return (min + rng() * span) % 360;
}
function randomOklch(rng, constraints = DEFAULT_CONSTRAINTS) {
  const l = lerp(constraints.lightnessMin, constraints.lightnessMax, rng());
  const h = pickHue(rng, constraints.hueMin, constraints.hueMax);
  const ceiling = Math.min(constraints.chromaMax, maxChroma(l, h));
  const floor = Math.min(constraints.chromaMin, ceiling);
  const c = floor + (ceiling - floor) * Math.sqrt(rng());
  return { l, c, h };
}
function randomSrgb(rng, constraints = DEFAULT_CONSTRAINTS) {
  return srgb8FromOklch(randomOklch(rng, constraints));
}
function randomAlpha(rng) {
  return Math.round(lerp(0.2, 1, rng()) * 100) / 100;
}
var PALETTE_TYPES = [
  "random",
  "analogous",
  "complementary",
  "split-complementary",
  "triadic",
  "tetradic",
  "monochrome"
];
var HARMONY_HUES = {
  complementary: [0, 180],
  "split-complementary": [0, 150, 210],
  triadic: [0, 120, 240],
  tetradic: [0, 90, 180, 270]
};
var LIGHTNESS_STEPS = [0, 0.06, -0.05, 0.03];
function paletteSize(type, count) {
  switch (type) {
    case "complementary":
    case "split-complementary":
    case "triadic":
    case "tetradic":
      return HARMONY_HUES[type].length;
    default:
      return count;
  }
}
function buildPalette(type, base, count, rng, constraints = DEFAULT_CONSTRAINTS) {
  const wrap = (h) => (h % 360 + 360) % 360;
  const shade = (l, h, c) => {
    const lightness = clamp(l, 0.12, 0.97);
    return srgb8FromOklch({
      l: lightness,
      c: Math.min(c, maxChroma(lightness, h)),
      h
    });
  };
  switch (type) {
    case "random":
      return Array.from({ length: count }, () => randomSrgb(rng, constraints));
    case "analogous": {
      const step = 28;
      return Array.from(
        { length: count },
        (_, i) => shade(base.l + (rng() - 0.5) * 0.12, wrap(base.h + (i - (count - 1) / 2) * step), base.c)
      );
    }
    case "monochrome":
      return Array.from({ length: count }, (_, i) => {
        const l = count === 1 ? base.l : lerp(0.28, 0.94, i / (count - 1));
        const chromaScale = 1 - Math.abs(l - 0.62) * 0.9;
        return shade(l, base.h, base.c * chromaScale);
      });
    default:
      return HARMONY_HUES[type].map(
        (offset, i) => shade(
          base.l + (LIGHTNESS_STEPS[i % LIGHTNESS_STEPS.length] ?? 0),
          wrap(base.h + offset),
          base.c
        )
      );
  }
}
var GRADIENT_TYPES = ["linear", "radial", "conic"];
function buildGradient(type, stopCount, angle, rng, constraints = DEFAULT_CONSTRAINTS) {
  const base = randomOklch(rng, constraints);
  const spread = lerp(25, 80, rng()) * (rng() < 0.5 ? -1 : 1);
  const stops = Array.from({ length: stopCount }, (_, i) => {
    const t = stopCount === 1 ? 0 : i / (stopCount - 1);
    const l = clamp(base.l + (rng() - 0.5) * 0.18, 0.2, 0.95);
    const h = ((base.h + spread * i) % 360 + 360) % 360;
    const c = Math.min(base.c * lerp(0.9, 1.1, rng()), maxChroma(l, h));
    return { color: srgb8FromOklch({ l, c, h }), position: Math.round(t * 100) };
  });
  return { type, angle, stops };
}

// src/lib/color/parse.ts
import { parse } from "culori";

// src/lib/color/names.ts
import { colornames } from "color-name-list";
import { colorsNamed, converter as converter2 } from "culori";
var toOklab2 = converter2("oklab");
var CSS_NAMED = new Map(Object.entries(colorsNamed));
var index;
function getIndex() {
  if (index) return index;
  const oklab = new Float32Array(colornames.length * 3);
  const byLowerName = /* @__PURE__ */ new Map();
  colornames.forEach((entry, i) => {
    const lab = toOklab2(entry.hex);
    if (!lab) throw new Error(`color-name-list entry has an invalid hex: ${entry.name}`);
    oklab[i * 3] = lab.l;
    oklab[i * 3 + 1] = lab.a;
    oklab[i * 3 + 2] = lab.b;
    byLowerName.set(entry.name.toLowerCase(), entry.hex);
  });
  index = { entries: colornames, oklab, byLowerName };
  return index;
}
function nearestNames(color, limit = 1) {
  const { entries, oklab } = getIndex();
  const target = toOklab2(culoriRgb({ ...color, a: 1 }));
  const best = [];
  for (let i = 0; i < entries.length; i++) {
    const dl = (oklab[i * 3] ?? 0) - target.l;
    const da = (oklab[i * 3 + 1] ?? 0) - target.a;
    const db = (oklab[i * 3 + 2] ?? 0) - target.b;
    const d = dl * dl + da * da + db * db;
    const worst = best[best.length - 1];
    if (best.length === limit && worst !== void 0 && d >= worst.d) continue;
    let at = best.length;
    while (at > 0 && (best[at - 1]?.d ?? 0) > d) at--;
    best.splice(at, 0, { i, d });
    if (best.length > limit) best.pop();
  }
  const opaqueHex = toHex({ ...color, a: 1 });
  return best.flatMap(({ i, d }) => {
    const entry = entries[i];
    if (!entry) return [];
    return [
      {
        name: entry.name,
        hex: entry.hex.toLowerCase(),
        exact: entry.hex.toLowerCase() === opaqueHex,
        distance: round(Math.sqrt(d) * 100, 2)
      }
    ];
  });
}
function hexForName(name) {
  const key = name.trim().toLowerCase();
  const css = CSS_NAMED.get(key);
  if (css !== void 0) {
    const hex = (n) => n.toString(16).padStart(2, "0");
    return `#${hex(css >> 16 & 255)}${hex(css >> 8 & 255)}${hex(css & 255)}`;
  }
  return getIndex().byLowerName.get(key);
}
var cssByHex;
function cssKeywordFor(color) {
  if (!cssByHex) {
    cssByHex = /* @__PURE__ */ new Map();
    for (const [keyword, value] of CSS_NAMED) {
      const hex = `#${value.toString(16).padStart(6, "0")}`;
      if (!cssByHex.has(hex)) cssByHex.set(hex, keyword);
    }
  }
  return cssByHex.get(toHex({ ...color, a: 1 })) ?? null;
}

// src/lib/color/parse.ts
var BARE_HEX = /^[0-9a-f]{3,4}$|^[0-9a-f]{6}$|^[0-9a-f]{8}$/i;
var NUMBER = /-?\d*\.?\d+/g;
function numbers(input) {
  return (input.match(NUMBER) ?? []).map(Number);
}
function parseExtra(input) {
  const cmyk = /^cmyk\(([^)]*)\)$/i.exec(input);
  if (cmyk?.[1] !== void 0) {
    const [c, m, y, k] = numbers(cmyk[1]);
    if (c === void 0 || m === void 0 || y === void 0 || k === void 0) return null;
    const asPercent = cmyk[1].includes("%") || [c, m, y, k].some((n) => n > 1);
    const f = (n) => Math.min(1, Math.max(0, asPercent ? n / 100 : n));
    const kk = f(k);
    return srgb8FromColor({
      mode: "rgb",
      r: (1 - f(c)) * (1 - kk),
      g: (1 - f(m)) * (1 - kk),
      b: (1 - f(y)) * (1 - kk)
    });
  }
  const hsv = /^hsv\(([^)]*)\)$/i.exec(input);
  if (hsv?.[1] !== void 0) {
    const [h, s, v] = numbers(hsv[1]);
    if (h === void 0 || s === void 0 || v === void 0) return null;
    return srgb8FromColor({
      mode: "hsv",
      h,
      s: Math.min(1, Math.max(0, s / 100)),
      v: Math.min(1, Math.max(0, v / 100))
    });
  }
  return null;
}
function parseColorInput(raw5) {
  const input = raw5.trim();
  if (input === "") return null;
  const hexInput = input.startsWith("#") ? input.slice(1) : input;
  if (BARE_HEX.test(hexInput)) {
    const parsed2 = parse(`#${hexInput}`);
    return parsed2 ? srgb8FromColor(parsed2) : null;
  }
  const extra = parseExtra(input);
  if (extra) return extra;
  const parsed = parse(input);
  if (parsed) return srgb8FromColor(parsed);
  const named = hexForName(input);
  if (named) {
    const fromName = parse(named);
    return fromName ? srgb8FromColor(fromName) : null;
  }
  return null;
}

// src/schemas-query.ts
import { z as z2 } from "@hono/zod-openapi";
var FORMAT_VALUES = [...FORMATS, "all"];
var num = (min, max) => z2.coerce.number().min(min).max(max);
var int = (min, max) => z2.coerce.number().int().min(min).max(max);
var flag = z2.enum(["true", "false"]).default("false").transform((v) => v === "true");
var format = z2.enum(FORMAT_VALUES).default("hex").openapi({
  description: "Output format for `value`. `all` returns every format and the raw channel numbers. `name` returns the nearest of about 32,000 color names.",
  example: "oklch"
});
var seed = z2.string().min(1).max(128).optional().openapi({
  description: "Same seed, same colors, on every request. Every response also returns the seed it used, so any result can be replayed.",
  example: "launch-day"
});
var alpha = z2.union([z2.literal("random"), num(0, 1)]).optional().openapi({
  description: "Opacity from 0 to 1, or `random`. Defaults to 1. Shows up in rgba, hsla and 8-digit hex.",
  example: "0.8"
});
var quip = flag.openapi({
  description: "Adds a one-line opinion about the color. Off by default so the schema stays strict.",
  example: "false"
});
var filters = {
  hueMin: num(0, 360).optional().openapi({
    description: "OKLCH hue, 0 to 360. If hueMin is greater than hueMax the range wraps, so 330 to 30 means reds and magentas.",
    example: "200"
  }),
  hueMax: num(0, 360).optional().openapi({ description: "OKLCH hue upper bound.", example: "260" }),
  lightnessMin: num(0, 1).optional().openapi({
    description: "OKLCH lightness lower bound, 0 to 1. Default band is 0.25 to 0.93.",
    example: "0.4"
  }),
  lightnessMax: num(0, 1).optional().openapi({ description: "OKLCH lightness upper bound.", example: "0.8" }),
  chromaMin: num(0, 0.4).optional().openapi({
    description: "OKLCH chroma lower bound, 0 to 0.4. Near 0 is gray.",
    example: "0.05"
  }),
  chromaMax: num(0, 0.4).optional().openapi({
    description: "OKLCH chroma upper bound. Capped by what sRGB can display at that lightness and hue.",
    example: "0.3"
  })
};
function validRanges(q, ctx) {
  if (q.lightnessMin !== void 0 && q.lightnessMax !== void 0 && q.lightnessMin > q.lightnessMax) {
    ctx.addIssue({
      code: "custom",
      path: ["lightnessMin"],
      message: "lightnessMin must not exceed lightnessMax"
    });
  }
  if (q.chromaMin !== void 0 && q.chromaMax !== void 0 && q.chromaMin > q.chromaMax) {
    ctx.addIssue({
      code: "custom",
      path: ["chromaMin"],
      message: "chromaMin must not exceed chromaMax"
    });
  }
}
function toConstraints(q) {
  const lightness = q.lightnessMin !== void 0 || q.lightnessMax !== void 0;
  const chroma = q.chromaMin !== void 0 || q.chromaMax !== void 0;
  return {
    hueMin: q.hueMin ?? 0,
    hueMax: q.hueMax ?? 360,
    lightnessMin: q.lightnessMin ?? (lightness ? 0 : DEFAULT_CONSTRAINTS.lightnessMin),
    lightnessMax: q.lightnessMax ?? (lightness ? 1 : DEFAULT_CONSTRAINTS.lightnessMax),
    chromaMin: q.chromaMin ?? (chroma ? 0 : DEFAULT_CONSTRAINTS.chromaMin),
    chromaMax: q.chromaMax ?? (chroma ? 0.4 : DEFAULT_CONSTRAINTS.chromaMax)
  };
}
var ColorQuery = z2.object({ format, alpha, seed, quip, ...filters }).superRefine(validRanges);
var ColorsQuery = z2.object({
  count: int(1, 100).default(5).openapi({ description: "How many colors, 1 to 100.", example: "5" }),
  format,
  alpha,
  seed,
  quip,
  ...filters
}).superRefine(validRanges);
var PaletteQuery = z2.object({
  type: z2.enum(PALETTE_TYPES).default("random").openapi({
    description: "Harmony rule. `complementary`, `split-complementary`, `triadic` and `tetradic` have a fixed size and ignore `count`.",
    example: "triadic"
  }),
  count: int(2, 12).default(5).openapi({
    description: "Palette size for `random`, `analogous` and `monochrome`.",
    example: "5"
  }),
  base: z2.string().min(1).max(200).optional().openapi({
    description: "Anchor color in any format. Hex without the hash works. Omit it for a random anchor.",
    example: "oklch(0.7 0.15 150)"
  }),
  format,
  seed,
  quip,
  ...filters
}).superRefine(validRanges);
var GradientQuery = z2.object({
  type: z2.enum(GRADIENT_TYPES).default("linear").openapi({ description: "Gradient shape.", example: "linear" }),
  stops: int(2, 6).default(3).openapi({ description: "Number of color stops, 2 to 6.", example: "3" }),
  angle: num(0, 360).default(135).openapi({
    description: "Degrees. Direction for linear, starting angle for conic. Ignored by radial.",
    example: "135"
  }),
  format,
  seed,
  ...filters
}).superRefine(validRanges);
var ContrastQuery = z2.object({
  fg: z2.string().min(1).max(200).optional().openapi({
    description: "Foreground color, any format. With `bg` it is a check. Alone it pins the foreground and finds a background.",
    example: "#141414"
  }),
  bg: z2.string().min(1).max(200).optional().openapi({
    description: "Background color, any format. Alone it pins the background and finds a foreground.",
    example: "white"
  }),
  level: z2.enum(["AA", "AAA", "AA-large"]).default("AA").openapi({
    description: "Minimum WCAG level to generate for: AA is 4.5:1, AAA is 7:1, AA-large is 3:1. Ignored when both colors are given.",
    example: "AA"
  }),
  minRatio: num(1, 21).optional().openapi({ description: "Exact minimum ratio, 1 to 21. Overrides `level`.", example: "4.5" }),
  format,
  seed
});
var ConvertQuery = z2.object({
  color: z2.string().min(1).max(200).openapi({
    description: "Any color: hex with or without #, rgb, hsl, hwb, hsv, lab, lch, oklab, oklch, cmyk, a CSS keyword, or a color name.",
    example: "#ff8800"
  }),
  format: z2.enum(FORMAT_VALUES).default("all").openapi({ description: "Output format. Defaults to `all`.", example: "all" }),
  quip
});
var NamesQuery = z2.object({
  color: z2.string().min(1).max(200).openapi({ description: "Any color in any format.", example: "#ff8800" }),
  limit: int(1, 10).default(5).openapi({ description: "How many nearest names to return.", example: "5" })
});

// src/schemas-response.ts
import { z as z3 } from "@hono/zod-openapi";
var NameMatch = z3.object({
  name: z3.string().openapi({ example: "Pumpkin Orange" }),
  hex: z3.string().openapi({ example: "#ff8000" }),
  exact: z3.boolean(),
  distance: z3.number().openapi({
    description: "OKLab distance times 100. Under about 2 is hard to see.",
    example: 0.84
  })
}).openapi("NameMatch");
var channels = z3.object({
  rgb: z3.object({ r: z3.number(), g: z3.number(), b: z3.number() }),
  hsl: z3.object({ h: z3.number(), s: z3.number(), l: z3.number() }),
  hwb: z3.object({ h: z3.number(), w: z3.number(), b: z3.number() }),
  hsv: z3.object({ h: z3.number(), s: z3.number(), v: z3.number() }),
  lab: z3.object({ l: z3.number(), a: z3.number(), b: z3.number() }),
  lch: z3.object({ l: z3.number(), c: z3.number(), h: z3.number() }),
  oklab: z3.object({ l: z3.number(), a: z3.number(), b: z3.number() }),
  oklch: z3.object({ l: z3.number(), c: z3.number(), h: z3.number() }),
  cmyk: z3.object({ c: z3.number(), m: z3.number(), y: z3.number(), k: z3.number() })
}).openapi("Channels");
var Color = z3.object({
  hex: z3.string().openapi({ example: "#ff8800" }),
  value: z3.string().openapi({
    description: "The color in the requested format.",
    example: "oklch(0.745 0.178 59.6)"
  }),
  format: z3.enum(FORMATS),
  alpha: z3.number().openapi({ example: 1 }),
  name: NameMatch,
  cssName: z3.string().nullable().openapi({
    description: "Set only when the color is exactly a CSS named color.",
    example: null
  }),
  formats: z3.record(z3.enum(FORMATS), z3.string()).optional().openapi({ description: "Every format. Present when format=all." }),
  channels: channels.optional().openapi({ description: "Raw channel numbers. Present when format=all." }),
  quip: z3.string().optional().openapi({
    description: "Present when quip=true.",
    example: "Confident enough to be a traffic hazard."
  })
}).openapi("Color");
var Meta = z3.object({
  seed: z3.string().openapi({
    description: "Pass this back as `seed` to replay the result.",
    example: "9f3a1c7e"
  })
}).openapi("Meta");
var ColorResponse = z3.object({ data: Color, meta: Meta });
var ColorsResponse = z3.object({
  data: z3.array(Color),
  meta: Meta.extend({ count: z3.number() })
});
var PaletteResponse = z3.object({
  data: z3.object({ type: z3.enum(PALETTE_TYPES), base: Color, colors: z3.array(Color) }),
  meta: Meta
});
var GradientResponse = z3.object({
  data: z3.object({
    type: z3.enum(GRADIENT_TYPES),
    angle: z3.number(),
    css: z3.string().openapi({
      description: "Interpolated in OKLCH, which keeps midpoints from going gray.",
      example: "linear-gradient(in oklch 135deg, #ff7a59 0%, #c93fd1 50%, #3f5bd1 100%)"
    }),
    cssFallback: z3.string().openapi({ description: "Same gradient in default sRGB interpolation for older browsers." }),
    stops: z3.array(z3.object({ position: z3.number(), color: Color }))
  }),
  meta: Meta
});
var ContrastResponse = z3.object({
  data: z3.object({
    foreground: Color,
    background: Color,
    generated: z3.enum(["both", "foreground", "background", "none"]).openapi({ description: "Which side was generated. `none` means you supplied both." }),
    wcag: z3.object({
      ratio: z3.number().openapi({ example: 7.2 }),
      aa: z3.boolean(),
      aaLarge: z3.boolean(),
      aaa: z3.boolean(),
      aaaLarge: z3.boolean()
    }),
    apca: z3.object({
      lc: z3.number().openapi({
        description: "APCA lightness contrast. Magnitude 60 or more is comfortable for body text.",
        example: 78.4
      })
    })
  }),
  meta: Meta
});
var ConvertResponse = z3.object({ data: Color });
var NamesResponse = z3.object({
  data: z3.object({ input: Color, matches: z3.array(NameMatch) })
});
var ErrorResponse = z3.object({
  error: z3.object({
    code: z3.enum([
      "invalid_query",
      "invalid_color",
      "not_found",
      "rate_limited",
      "internal_error"
    ]),
    message: z3.string().openapi({ example: '"banana-ish" is not a color we recognize.' }),
    details: z3.array(z3.object({ param: z3.string(), message: z3.string() })),
    requestId: z3.string()
  })
}).openapi("Error");

// src/routes/helpers.ts
function autoSeed() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
var CACHEABLE = "public, max-age=3600, s-maxage=86400";
var UNCACHEABLE = "no-store";
function parseOrThrow(input, param) {
  const parsed = parseColorInput(input);
  if (parsed) return parsed;
  const shown = input.length > 60 ? `${input.slice(0, 60)}...` : input;
  throw new AppError(
    400,
    "invalid_color",
    `"${shown}" is not a color we recognize. Try #ff8800, rgb(255 136 0), oklch(0.74 0.18 64) or a name like darkorange.`,
    [{ param, message: "unrecognized color" }]
  );
}
function resolveAlpha(alpha2, rng) {
  if (alpha2 === "random") return randomAlpha(rng);
  return alpha2 ?? 1;
}
var errorResponses = {
  400: {
    description: "A parameter failed validation, or a color could not be parsed.",
    content: { "application/json": { schema: ErrorResponse } }
  },
  429: {
    description: "Rate limit exceeded. See the Retry-After header.",
    content: { "application/json": { schema: ErrorResponse } }
  }
};
var ok = (schema2, description) => ({
  200: { description, content: { "application/json": { schema: schema2 } } }
});
function issuesToDetails(issues) {
  return issues.map((i) => ({
    param: i.path.map(String).join(".") || "query",
    message: i.message
  }));
}

// src/routes/generate-routes.ts
import { createRoute } from "@hono/zod-openapi";

// src/lib/color/quips.ts
var QUIPS = {
  red: [
    "Urgent in a way nobody can explain.",
    "Stop-sign energy, minus the stopping.",
    "This color already replied all."
  ],
  orange: [
    "Safety cone, but make it a personality.",
    "Confident enough to be a traffic hazard.",
    "The color of a deadline that moved up."
  ],
  yellow: [
    "Loud, bright and entirely unbothered.",
    "Highlighter for text that was never important.",
    "Cheerful to the point of suspicion."
  ],
  green: [
    "Looks like growth in a quarterly report.",
    "Suspiciously healthy.",
    "The color of a build that passed on retry."
  ],
  cyan: [
    "Pool water that someone has to clean.",
    "Fresh from a mouthwash commercial.",
    "Cool, calm and slightly synthetic."
  ],
  blue: [
    "Trustworthy, in the way a bank logo is.",
    "The default for decisions nobody wanted to make.",
    "Calm. Corporate. Quietly in charge."
  ],
  purple: [
    "Royalty, or a very ambitious gradient.",
    "Almost a decision between blue and red.",
    "Mysterious until you see the invoice."
  ],
  pink: [
    "Soft on the outside, confident on the inside.",
    "Would absolutely be the accent color.",
    "Brave enough to be noticed."
  ],
  dark: [
    "Dark enough to hide a mistake.",
    "Practically a shadow with a hex code.",
    "Pitch black wearing a small disguise."
  ],
  light: [
    "So pale it almost counts as white.",
    "A color that avoids conflict.",
    "Whisper-quiet, ideal for a background."
  ],
  gray: [
    "Neutral, and proud of it.",
    "The color of a meeting that could have been an email.",
    "Beige for people who like cooler tones."
  ]
};
function moodOf({ l, c, h }) {
  if (c < 0.035) return "gray";
  if (l < 0.3) return "dark";
  if (l > 0.9) return "light";
  if (h < 20 || h >= 350) return "red";
  if (h < 65) return "orange";
  if (h < 105) return "yellow";
  if (h < 165) return "green";
  if (h < 215) return "cyan";
  if (h < 265) return "blue";
  if (h < 310) return "purple";
  return "pink";
}
function quipFor(color, hex) {
  const lines = QUIPS[moodOf(color)];
  let hash = 0;
  for (const ch of hex) hash = hash * 31 + ch.charCodeAt(0) >>> 0;
  return lines[hash % lines.length] ?? lines[0] ?? "";
}

// src/lib/color/payload.ts
function buildPayload(color, options) {
  const name = nearestNames(color, 1)[0];
  if (!name) throw new Error("color name index is empty");
  const hex = toHex(color);
  let channels2;
  const strings = /* @__PURE__ */ new Map();
  const css = (f) => {
    const hit = strings.get(f);
    if (hit !== void 0) return hit;
    const value2 = f === "hex" ? hex : cssString(color, channels2 ??= channelsOf(color), f);
    strings.set(f, value2);
    return value2;
  };
  const requested = options.format === "all" ? "hex" : options.format;
  const value = requested === "name" ? name.name : css(requested);
  return {
    hex,
    value,
    format: requested,
    alpha: color.a,
    name,
    cssName: cssKeywordFor(color),
    ...options.format === "all" ? {
      formats: {
        hex: css("hex"),
        rgb: css("rgb"),
        rgba: css("rgba"),
        hsl: css("hsl"),
        hsla: css("hsla"),
        hwb: css("hwb"),
        hsv: css("hsv"),
        lab: css("lab"),
        lch: css("lch"),
        oklab: css("oklab"),
        oklch: css("oklch"),
        cmyk: css("cmyk"),
        name: name.name
      },
      channels: channels2 ??= channelsOf(color)
    } : {},
    ...options.quip ? { quip: quipFor(toOklch3(color), hex) } : {}
  };
}

// src/lib/color/rng.ts
function xmur3(input) {
  let h = 1779033703 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    h = Math.imul(h ^ input.charCodeAt(i), 3432918353);
    h = h << 13 | h >>> 19;
  }
  return () => {
    h = Math.imul(h ^ h >>> 16, 2246822507);
    h = Math.imul(h ^ h >>> 13, 3266489909);
    h ^= h >>> 16;
    return h >>> 0;
  };
}
function mulberry32(seed2) {
  let a = seed2;
  return () => {
    a = a + 1831565813 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function createRng(seed2) {
  if (seed2 !== void 0) return mulberry32(xmur3(seed2)());
  const buffer = new Uint32Array(1);
  return () => {
    crypto.getRandomValues(buffer);
    return (buffer[0] ?? 0) / 4294967296;
  };
}

// src/routes/generate-routes.ts
var colorRoute = createRoute({
  method: "get",
  path: "/v1/color",
  tags: ["Colors"],
  summary: "One random color",
  description: "Returns a random color in the format you ask for. Sampling happens in OKLCH and is mapped into sRGB, so results are vivid and evenly spread across hues. Add `seed` to make it repeatable.",
  request: { query: ColorQuery },
  responses: { ...ok(ColorResponse, "A random color."), ...errorResponses }
});
var colorsRoute = createRoute({
  method: "get",
  path: "/v1/colors",
  tags: ["Colors"],
  summary: "Many random colors",
  description: "Up to 100 colors in one request. With the same seed, the first color matches `/v1/color`.",
  request: { query: ColorsQuery },
  responses: { ...ok(ColorsResponse, "A list of random colors."), ...errorResponses }
});
var paletteRoute = createRoute({
  method: "get",
  path: "/v1/palette",
  tags: ["Palettes"],
  summary: "A palette from a harmony rule",
  description: "Complementary, split-complementary, triadic, tetradic, analogous, monochrome or fully random. Anchor it with `base`, or let the API pick one.",
  request: { query: PaletteQuery },
  responses: { ...ok(PaletteResponse, "A palette and its anchor color."), ...errorResponses }
});
var gradientRoute = createRoute({
  method: "get",
  path: "/v1/gradient",
  tags: ["Gradients"],
  summary: "A random gradient",
  description: "Linear, radial or conic, as ready-to-paste CSS plus the stops as full color objects.",
  request: { query: GradientQuery },
  responses: { ...ok(GradientResponse, "A gradient."), ...errorResponses }
});
function registerColorRoutes(api2) {
  api2.openapi(colorRoute, (c) => {
    const q = c.req.valid("query");
    const seed2 = q.seed ?? autoSeed();
    const rng = createRng(seed2);
    const base = randomSrgb(rng, toConstraints(q));
    const color = { ...base, a: resolveAlpha(q.alpha, rng) };
    c.header("Cache-Control", q.seed === void 0 ? UNCACHEABLE : CACHEABLE);
    return c.json(
      { data: buildPayload(color, { format: q.format, quip: q.quip }), meta: { seed: seed2 } },
      200
    );
  });
  api2.openapi(colorsRoute, (c) => {
    const q = c.req.valid("query");
    const seed2 = q.seed ?? autoSeed();
    const rng = createRng(seed2);
    const constraints = toConstraints(q);
    const data = Array.from({ length: q.count }, () => {
      const base = randomSrgb(rng, constraints);
      return buildPayload(
        { ...base, a: resolveAlpha(q.alpha, rng) },
        { format: q.format, quip: q.quip }
      );
    });
    c.header("Cache-Control", q.seed === void 0 ? UNCACHEABLE : CACHEABLE);
    return c.json({ data, meta: { seed: seed2, count: data.length } }, 200);
  });
}
function registerPaletteRoute(api2) {
  api2.openapi(paletteRoute, (c) => {
    const q = c.req.valid("query");
    const seed2 = q.seed ?? autoSeed();
    const rng = createRng(seed2);
    const constraints = toConstraints(q);
    const type = q.type;
    const pinned = q.base !== void 0 ? parseOrThrow(q.base, "base") : void 0;
    const anchor = pinned ? toOklch3(pinned) : randomOklch(rng, constraints);
    const anchorColor = pinned ?? srgb8FromOklch(anchor);
    const size = paletteSize(type, q.count);
    let colors2;
    if (type === "random" && pinned) {
      colors2 = [pinned, ...buildPalette("random", anchor, size - 1, rng, constraints)];
    } else {
      colors2 = buildPalette(type, anchor, size, rng, constraints);
    }
    const options = { format: q.format, quip: q.quip };
    c.header("Cache-Control", q.seed === void 0 && !pinned ? UNCACHEABLE : CACHEABLE);
    return c.json(
      {
        data: {
          type,
          base: buildPayload(anchorColor, options),
          colors: colors2.map((color) => buildPayload(color, options))
        },
        meta: { seed: seed2 }
      },
      200
    );
  });
}
function registerGradientRoute(api2) {
  api2.openapi(gradientRoute, (c) => {
    const q = c.req.valid("query");
    const seed2 = q.seed ?? autoSeed();
    const gradient = buildGradient(q.type, q.stops, q.angle, createRng(seed2), toConstraints(q));
    const list = gradient.stops.map((s) => `${toHex(s.color)} ${s.position}%`).join(", ");
    const forms = {
      linear: {
        main: `linear-gradient(in oklch ${q.angle}deg, ${list})`,
        fallback: `linear-gradient(${q.angle}deg, ${list})`
      },
      radial: {
        main: `radial-gradient(in oklch circle at center, ${list})`,
        fallback: `radial-gradient(circle at center, ${list})`
      },
      conic: {
        main: `conic-gradient(in oklch from ${q.angle}deg at center, ${list})`,
        fallback: `conic-gradient(from ${q.angle}deg at center, ${list})`
      }
    };
    const css = forms[q.type];
    c.header("Cache-Control", q.seed === void 0 ? UNCACHEABLE : CACHEABLE);
    return c.json(
      {
        data: {
          type: gradient.type,
          angle: gradient.angle,
          css: css.main,
          cssFallback: css.fallback,
          stops: gradient.stops.map((s) => ({
            position: s.position,
            color: buildPayload(s.color, { format: q.format, quip: false })
          }))
        },
        meta: { seed: seed2 }
      },
      200
    );
  });
}
function registerGenerationRoutes(api2) {
  registerColorRoutes(api2);
  registerPaletteRoute(api2);
  registerGradientRoute(api2);
}

// src/routes/lookup-routes.ts
import { createRoute as createRoute2 } from "@hono/zod-openapi";

// src/lib/color/contrast.ts
function channelLuminance(value) {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
function luminance(c) {
  return 0.2126 * channelLuminance(c.r) + 0.7152 * channelLuminance(c.g) + 0.0722 * channelLuminance(c.b);
}
function wcagRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
function apcaLc(text, background) {
  const apcaY = (c) => {
    const y = 0.2126729 * (c.r / 255) ** 2.4 + 0.7151522 * (c.g / 255) ** 2.4 + 0.072175 * (c.b / 255) ** 2.4;
    return y < 0.022 ? y + (0.022 - y) ** 1.414 : y;
  };
  const yt = apcaY(text);
  const yb = apcaY(background);
  if (Math.abs(yb - yt) < 5e-4) return 0;
  if (yb > yt) {
    const sapc2 = (yb ** 0.56 - yt ** 0.57) * 1.14;
    return sapc2 < 0.1 ? 0 : (sapc2 - 0.027) * 100;
  }
  const sapc = (yb ** 0.65 - yt ** 0.62) * 1.14;
  return sapc > -0.1 ? 0 : (sapc + 0.027) * 100;
}
function contrastReport(foreground, background) {
  const ratio = wcagRatio(foreground, background);
  return {
    ratio: round(ratio, 2),
    aa: ratio >= 4.5,
    aaLarge: ratio >= 3,
    aaa: ratio >= 7,
    aaaLarge: ratio >= 4.5,
    apca: round(apcaLc(foreground, background), 1)
  };
}
var CONTRAST_LEVELS = { AA: 4.5, AAA: 7, "AA-large": 3 };
var WIDE = { ...DEFAULT_CONSTRAINTS, lightnessMin: 0.05, lightnessMax: 0.98 };
function randomContrastPair(rng, minRatio) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const background = randomSrgb(rng, WIDE);
    for (let tries = 0; tries < 8; tries++) {
      const foreground = randomSrgb(rng, WIDE);
      if (wcagRatio(foreground, background) >= minRatio) return { foreground, background };
    }
  }
  return {
    foreground: { r: 255, g: 255, b: 255, a: 1 },
    background: { r: 0, g: 0, b: 0, a: 1 }
  };
}

// src/routes/lookup-routes.ts
var contrastRoute = createRoute2({
  method: "get",
  path: "/v1/contrast",
  tags: ["Accessibility"],
  summary: "Contrast pairs and checks",
  description: "Give `fg` and `bg` to check a pair. Give one to get a partner that meets the level. Give neither for a random accessible pair. Reports WCAG 2 ratio and APCA Lc.",
  request: { query: ContrastQuery },
  responses: {
    ...ok(ContrastResponse, "A foreground and background with their contrast."),
    ...errorResponses
  }
});
var convertRoute = createRoute2({
  method: "get",
  path: "/v1/convert",
  tags: ["Conversion"],
  summary: "Convert any color to any format",
  description: "Accepts hex with or without a hash, rgb, hsl, hwb, hsv, lab, lch, oklab, oklch, cmyk, CSS keywords and color names. Out-of-gamut input is mapped into sRGB by reducing chroma.",
  request: { query: ConvertQuery },
  responses: { ...ok(ConvertResponse, "The color in every requested format."), ...errorResponses }
});
var namesRoute = createRoute2({
  method: "get",
  path: "/v1/names",
  tags: ["Conversion"],
  summary: "Nearest color names",
  description: "Looks up the closest names in a list of about 32,000, ranked by perceptual distance in OKLab.",
  request: { query: NamesQuery },
  responses: { ...ok(NamesResponse, "The nearest names, closest first."), ...errorResponses }
});
function findPartner(fixed, minRatio, rng) {
  for (let i = 0; i < 300; i++) {
    const candidate = randomSrgb(rng, {
      hueMin: 0,
      hueMax: 360,
      lightnessMin: 0.02,
      lightnessMax: 0.99,
      chromaMin: 0,
      chromaMax: 0.4
    });
    if (wcagRatio(candidate, fixed) >= minRatio) return candidate;
  }
  const white = { r: 255, g: 255, b: 255, a: 1 };
  const black = { r: 0, g: 0, b: 0, a: 1 };
  return wcagRatio(white, fixed) >= wcagRatio(black, fixed) ? white : black;
}
function registerContrastRoute(api2) {
  api2.openapi(contrastRoute, (c) => {
    const q = c.req.valid("query");
    const seed2 = q.seed ?? autoSeed();
    const rng = createRng(seed2);
    const minRatio = q.minRatio ?? CONTRAST_LEVELS[q.level];
    const fg = q.fg !== void 0 ? parseOrThrow(q.fg, "fg") : void 0;
    const bg = q.bg !== void 0 ? parseOrThrow(q.bg, "bg") : void 0;
    let foreground;
    let background;
    let generated;
    if (fg && bg) {
      [foreground, background, generated] = [fg, bg, "none"];
    } else if (fg || bg) {
      const fixed = fg ?? bg;
      if (!fixed) throw new AppError(500, "internal_error", "unreachable");
      const partner = findPartner(fixed, minRatio, rng);
      if (fg) [foreground, background, generated] = [fg, partner, "background"];
      else [foreground, background, generated] = [partner, fixed, "foreground"];
    } else {
      ({ foreground, background } = randomContrastPair(rng, minRatio));
      generated = "both";
    }
    const report = contrastReport(foreground, background);
    const options = { format: q.format, quip: false };
    c.header(
      "Cache-Control",
      q.seed === void 0 && generated !== "none" ? UNCACHEABLE : CACHEABLE
    );
    return c.json(
      {
        data: {
          foreground: buildPayload(foreground, options),
          background: buildPayload(background, options),
          generated,
          wcag: {
            ratio: report.ratio,
            aa: report.aa,
            aaLarge: report.aaLarge,
            aaa: report.aaa,
            aaaLarge: report.aaaLarge
          },
          apca: { lc: report.apca }
        },
        meta: { seed: seed2 }
      },
      200
    );
  });
}
function registerConvertRoute(api2) {
  api2.openapi(convertRoute, (c) => {
    const q = c.req.valid("query");
    c.header("Cache-Control", CACHEABLE);
    return c.json(
      { data: buildPayload(parseOrThrow(q.color, "color"), { format: q.format, quip: q.quip }) },
      200
    );
  });
}
function registerNamesRoute(api2) {
  api2.openapi(namesRoute, (c) => {
    const q = c.req.valid("query");
    const color = parseOrThrow(q.color, "color");
    c.header("Cache-Control", CACHEABLE);
    return c.json(
      {
        data: {
          input: buildPayload(color, { format: "hex", quip: false }),
          matches: nearestNames(color, q.limit)
        }
      },
      200
    );
  });
}
function registerLookupRoutes(api2) {
  registerContrastRoute(api2);
  registerConvertRoute(api2);
  registerNamesRoute(api2);
}

// src/routes/api.ts
var api = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      const details = issuesToDetails(result.error.issues);
      const first = details[0];
      const message = first ? `${first.param}: ${first.message}` : "Query parameters did not validate.";
      return c.json(errorBody("invalid_query", message, c.get("requestId"), details), 400);
    }
    return void 0;
  }
});
registerGenerationRoutes(api);
registerLookupRoutes(api);

// src/generated/docs/quickstart-html.ts
var html = '<p>Random Color as a Service returns colors over plain HTTP. There is nothing to sign up for and nothing to install. Send a <code>GET</code>, get JSON.</p>\n<h2 id="your-first-color">Your first color</h2>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/color?format=oklch&amp;seed=hello</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#262c9a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch(0.372 0.174 271.9)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "North Star Blue"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#223399"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.46</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hello"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<p><code>value</code> is the color in the format you asked for. <code>hex</code> is always there. <code>name</code> is the closest entry from a list of about 32,000 color names. <code>meta.seed</code> is the seed that produced the result.</p>\n<p>Without <code>seed</code>, every request is different. Here it is from your terminal:</p>\n<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabIndex="0"><code><span class="line"><span style="color:#000000;font-weight:bold">curl</span><span style="color:#A3400A"> &quot;https://your-host/v1/color?format=oklch&quot;</span></span></code></pre>\n<h2 id="pick-a-format">Pick a format</h2>\n<p>Pass <code>format</code> with any of <code>hex</code>, <code>rgb</code>, <code>rgba</code>, <code>hsl</code>, <code>hsla</code>, <code>hwb</code>, <code>hsv</code>, <code>lab</code>, <code>lch</code>, <code>oklab</code>, <code>oklch</code>, <code>cmyk</code> or <code>name</code>. Pass <code>all</code> to get every format and the raw channel numbers in one response. See <a href="/docs/formats">Formats</a>.</p>\n<h2 id="get-it-again">Get it again</h2>\n<p>Every response includes the seed it used. Send that seed back and you get the same color on any machine, any day.</p>\n<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabIndex="0"><code><span class="line"><span style="color:#000000;font-weight:bold">curl</span><span style="color:#A3400A"> &quot;https://your-host/v1/color?seed=hello&quot;</span></span></code></pre>\n<p>More in <a href="/docs/seeds-and-caching">Seeds and caching</a>.</p>\n<h2 id="call-it-from-a-browser">Call it from a browser</h2>\n<p>CORS is open on every <code>/v1</code> endpoint, so a plain <code>fetch</code> works from any origin.</p>\n<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabIndex="0"><code><span class="line"><span style="color:#0B5CAD;font-weight:bold">const</span><span style="color:#000000"> res </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#0B5CAD;font-weight:bold"> await</span><span style="color:#000000;font-weight:bold"> fetch</span><span style="color:#6B6B6B">(</span><span style="color:#A3400A">&#39;https://your-host/v1/color?format=hex&#39;</span><span style="color:#6B6B6B">);</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">const</span><span style="color:#6B6B6B"> {</span><span style="color:#000000"> data </span><span style="color:#6B6B6B">}</span><span style="color:#6B6B6B;font-weight:bold"> =</span><span style="color:#0B5CAD;font-weight:bold"> await</span><span style="color:#000000"> res</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">json</span><span style="color:#6B6B6B">();</span></span>\n<span class="line"><span style="color:#000000">document</span><span style="color:#6B6B6B">.</span><span style="color:#000000">body</span><span style="color:#6B6B6B">.</span><span style="color:#000000">style</span><span style="color:#6B6B6B">.</span><span style="color:#000000">background </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#000000"> data</span><span style="color:#6B6B6B">.</span><span style="color:#000000">hex</span><span style="color:#6B6B6B">;</span></span></code></pre>\n<aside class="callout callout--note"><div class="callout__body"><p>Rate limits apply per IP and every response tells you where you stand. See <a href="/docs/errors-and-limits">Errors and limits</a>.</p></div></aside>\n<h2 id="where-next">Where next</h2>\n<ul>\n<li><a href="/docs/formats">Formats</a> lists everything the API can speak and everything it can read.</li>\n<li><a href="/docs/colors">Random colors</a> covers filters by hue, lightness and chroma.</li>\n<li><a href="/docs/palettes">Palettes</a>, <a href="/docs/gradients">Gradients</a> and <a href="/docs/contrast">Contrast</a> cover the rest of the endpoints.</li>\n<li>The <a href="/reference">API reference</a> lets you send real requests from the page.</li>\n</ul>';

// src/generated/docs/quickstart-markdown.ts
var markdown = '# Quickstart\n\nRandom Color as a Service returns colors over plain HTTP. There is nothing to sign up for and nothing to install. Send a `GET`, get JSON.\n\n## Your first color\n\n```http\nGET /v1/color?format=oklch&seed=hello\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "hex": "#262c9a",\n    "value": "oklch(0.372 0.174 271.9)",\n    "format": "oklch",\n    "alpha": 1,\n    "name": {\n      "name": "North Star Blue",\n      "hex": "#223399",\n      "exact": false,\n      "distance": 1.46\n    },\n    "cssName": null\n  },\n  "meta": {\n    "seed": "hello"\n  }\n}\n```\n\n`value` is the color in the format you asked for. `hex` is always there. `name` is the closest entry from a list of about 32,000 color names. `meta.seed` is the seed that produced the result.\n\nWithout `seed`, every request is different. Here it is from your terminal:\n\n```bash\ncurl "https://your-host/v1/color?format=oklch"\n```\n\n## Pick a format\n\nPass `format` with any of `hex`, `rgb`, `rgba`, `hsl`, `hsla`, `hwb`, `hsv`, `lab`, `lch`, `oklab`, `oklch`, `cmyk` or `name`. Pass `all` to get every format and the raw channel numbers in one response. See [Formats](/docs/formats).\n\n## Get it again\n\nEvery response includes the seed it used. Send that seed back and you get the same color on any machine, any day.\n\n```bash\ncurl "https://your-host/v1/color?seed=hello"\n```\n\nMore in [Seeds and caching](/docs/seeds-and-caching).\n\n## Call it from a browser\n\nCORS is open on every `/v1` endpoint, so a plain `fetch` works from any origin.\n\n```typescript\nconst res = await fetch(\'https://your-host/v1/color?format=hex\');\nconst { data } = await res.json();\ndocument.body.style.background = data.hex;\n```\n\n> Rate limits apply per IP and every response tells you where you stand. See [Errors and limits](/docs/errors-and-limits).\n\n## Where next\n\n- [Formats](/docs/formats) lists everything the API can speak and everything it can read.\n- [Random colors](/docs/colors) covers filters by hue, lightness and chroma.\n- [Palettes](/docs/palettes), [Gradients](/docs/gradients) and [Contrast](/docs/contrast) cover the rest of the endpoints.\n- The [API reference](/reference) lets you send real requests from the page.\n';

// src/generated/docs/quickstart.ts
var quickstart = {
  slug: "quickstart",
  title: "Quickstart",
  description: "Get your first random color in one request. No signup, no key.",
  group: "Start",
  order: 1,
  html,
  headings: [
    { level: 2, id: "your-first-color", text: "Your first color" },
    { level: 2, id: "pick-a-format", text: "Pick a format" },
    { level: 2, id: "get-it-again", text: "Get it again" },
    { level: 2, id: "call-it-from-a-browser", text: "Call it from a browser" },
    { level: 2, id: "where-next", text: "Where next" }
  ],
  markdown
};

// src/generated/docs/formats-html.ts
var html2 = '<p>Every endpoint takes a <code>format</code> parameter. Each color in a response has a <code>value</code> in that format, plus a <code>hex</code> that is always present.</p>\n<h2 id="what-the-api-writes">What the API writes</h2>\n<p>This table is generated by the same code that serves the API, using one color.</p>\n<div class="table-wrap"><table><thead><tr><th>format</th><th>#ff8800 as</th><th>notes</th></tr></thead><tbody><tr><td><code>hex</code></td><td><code>#ff8800</code></td><td>6 digits, or 8 when alpha is below 1</td></tr><tr><td><code>rgb</code></td><td><code>rgb(255 136 0)</code></td><td>CSS Color 4 syntax, channels 0 to 255</td></tr><tr><td><code>rgba</code></td><td><code>rgba(255, 136, 0, 1)</code></td><td>Legacy comma syntax, always carries alpha</td></tr><tr><td><code>hsl</code></td><td><code>hsl(32 100% 50%)</code></td><td>Hue in degrees, saturation and lightness in percent</td></tr><tr><td><code>hsla</code></td><td><code>hsla(32, 100%, 50%, 1)</code></td><td>Legacy comma syntax, always carries alpha</td></tr><tr><td><code>hwb</code></td><td><code>hwb(32 0% 0%)</code></td><td>Hue, whiteness, blackness</td></tr><tr><td><code>hsv</code></td><td><code>hsv(32 100% 100%)</code></td><td>Not CSS. Hue, saturation, value</td></tr><tr><td><code>lab</code></td><td><code>lab(69.4 41.7 75.7)</code></td><td>CIE Lab, D50</td></tr><tr><td><code>lch</code></td><td><code>lch(69.4 86.4 61.1)</code></td><td>CIE LCH, D50</td></tr><tr><td><code>oklab</code></td><td><code>oklab(0.744 0.1 0.151)</code></td><td>Perceptually uniform Lab</td></tr><tr><td><code>oklch</code></td><td><code>oklch(0.744 0.181 56.5)</code></td><td>Perceptually uniform LCH. Best for adjusting colors</td></tr><tr><td><code>cmyk</code></td><td><code>cmyk(0% 47% 100% 0%)</code></td><td>Not CSS. Naive conversion, integer percentages</td></tr><tr><td><code>name</code></td><td><code>Mandarin Jelly</code></td><td>Nearest of about 32,000 names</td></tr></tbody></table></div>\n<p>Two choices worth knowing:</p>\n<ul>\n<li>Modern space-separated CSS Color 4 syntax is used everywhere except <code>rgba()</code> and <code>hsla()</code>, which keep the comma form their names imply.</li>\n<li><code>hsv</code> and <code>cmyk</code> are not CSS. <code>cmyk</code> is a naive conversion with integer percentages, so a round trip can drift by a unit. It is meant for display, not for print work.</li>\n</ul>\n<h2 id="every-format-at-once">Every format at once</h2>\n<p>Pass <code>format=all</code> to get <code>formats</code> (every string) and <code>channels</code> (the raw numbers). Useful when you are building a color picker.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/color?format=all&amp;seed=hello</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#262c9a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#262c9a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "North Star Blue"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#223399"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.46</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">formats</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#262c9a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">rgb</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "rgb(38 44 154)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">rgba</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "rgba(38, 44, 154, 1)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hsl</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hsl(237 60% 38%)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hsla</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hsla(237, 60%, 38%, 1)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hwb</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hwb(237 15% 40%)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hsv</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hsv(237 75% 60%)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">lab</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "lab(24.3 29.1 -61.8)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">lch</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "lch(24.3 68.3 295.2)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">oklab</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklab(0.372 0.006 -0.174)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">oklch</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch(0.372 0.174 271.9)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cmyk</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "cmyk(75% 71% 0% 40%)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "North Star Blue"</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">channels</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">rgb</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">r</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 38</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">g</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 44</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">b</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 154</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hsl</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">h</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 237</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">s</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 60</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">l</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 38</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hwb</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">h</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 237</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">w</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 15</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">b</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 40</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hsv</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">h</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 237</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">s</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 75</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">v</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 60</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">lab</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">l</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 24.3</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">a</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 29.1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">b</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> -61.8</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">lch</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">l</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 24.3</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">c</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 68.3</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">h</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 295.2</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">oklab</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">l</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.372</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">a</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.006</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">b</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> -0.174</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">oklch</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">l</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.372</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">c</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.174</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">h</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 271.9</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cmyk</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">c</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 75</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">m</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 71</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">y</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">k</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 40</span></span>\n<span class="line"><span style="color:#6B6B6B">      }</span></span>\n<span class="line"><span style="color:#6B6B6B">    }</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hello"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<h2 id="transparency">Transparency</h2>\n<p>Add <code>alpha</code> between 0 and 1, or <code>random</code>. The hex becomes eight digits and the CSS formats gain an alpha channel.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/color?format=rgba&amp;alpha=0.5&amp;seed=hello</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#262c9a80"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "rgba(38, 44, 154, 0.5)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "rgba"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.5</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "North Star Blue"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#223399"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.46</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hello"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<h2 id="what-the-api-reads">What the API reads</h2>\n<p>Anywhere a parameter takes a color (<code>base</code>, <code>fg</code>, <code>bg</code>, <code>color</code>) it accepts all of these, with or without a leading hash and in any letter case.</p>\n<table><thead><tr><th>You send</th><th>Understood as</th></tr></thead><tbody><tr><td><code>f80</code>, <code>#f80</code>, <code>ff8800</code>, <code>#FF8800</code></td><td>hex</td></tr><tr><td><code>ff880080</code></td><td>hex with alpha</td></tr><tr><td><code>rgb(255 136 0)</code>, <code>rgb(255, 136, 0)</code></td><td>rgb</td></tr><tr><td><code>hsl(32 100% 50%)</code></td><td>hsl</td></tr><tr><td><code>hwb(32 0% 0%)</code></td><td>hwb</td></tr><tr><td><code>lab(...)</code>, <code>lch(...)</code></td><td>CIE Lab and LCH</td></tr><tr><td><code>oklab(...)</code>, <code>oklch(0.74 0.18 64)</code></td><td>OKLab and OKLCH</td></tr><tr><td><code>hsv(32 100% 100%)</code>, <code>cmyk(0% 47% 100% 0%)</code></td><td>hsv and cmyk</td></tr><tr><td><code>darkorange</code></td><td>any CSS keyword</td></tr><tr><td><code>Casa del Mar</code></td><td>any name from the 32,000 name list</td></tr></tbody></table>\n<aside class="callout callout--note"><div class="callout__body"><p>Colors outside the sRGB gamut, such as <code>oklch(0.7 0.4 150)</code>, are pulled in by reducing chroma while keeping lightness and hue. They are never clipped channel by channel, which would shift the hue.</p></div></aside>';

// src/generated/docs/formats-markdown.ts
var markdown2 = '# Formats\n\nEvery endpoint takes a `format` parameter. Each color in a response has a `value` in that format, plus a `hex` that is always present.\n\n## What the API writes\n\nThis table is generated by the same code that serves the API, using one color.\n\n| format | #ff8800 as | notes |\n| --- | --- | --- |\n| `hex` | `#ff8800` | 6 digits, or 8 when alpha is below 1 |\n| `rgb` | `rgb(255 136 0)` | CSS Color 4 syntax, channels 0 to 255 |\n| `rgba` | `rgba(255, 136, 0, 1)` | Legacy comma syntax, always carries alpha |\n| `hsl` | `hsl(32 100% 50%)` | Hue in degrees, saturation and lightness in percent |\n| `hsla` | `hsla(32, 100%, 50%, 1)` | Legacy comma syntax, always carries alpha |\n| `hwb` | `hwb(32 0% 0%)` | Hue, whiteness, blackness |\n| `hsv` | `hsv(32 100% 100%)` | Not CSS. Hue, saturation, value |\n| `lab` | `lab(69.4 41.7 75.7)` | CIE Lab, D50 |\n| `lch` | `lch(69.4 86.4 61.1)` | CIE LCH, D50 |\n| `oklab` | `oklab(0.744 0.1 0.151)` | Perceptually uniform Lab |\n| `oklch` | `oklch(0.744 0.181 56.5)` | Perceptually uniform LCH. Best for adjusting colors |\n| `cmyk` | `cmyk(0% 47% 100% 0%)` | Not CSS. Naive conversion, integer percentages |\n| `name` | `Mandarin Jelly` | Nearest of about 32,000 names |\n\nTwo choices worth knowing:\n\n- Modern space-separated CSS Color 4 syntax is used everywhere except `rgba()` and `hsla()`, which keep the comma form their names imply.\n- `hsv` and `cmyk` are not CSS. `cmyk` is a naive conversion with integer percentages, so a round trip can drift by a unit. It is meant for display, not for print work.\n\n## Every format at once\n\nPass `format=all` to get `formats` (every string) and `channels` (the raw numbers). Useful when you are building a color picker.\n\n```http\nGET /v1/color?format=all&seed=hello\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "hex": "#262c9a",\n    "value": "#262c9a",\n    "format": "hex",\n    "alpha": 1,\n    "name": {\n      "name": "North Star Blue",\n      "hex": "#223399",\n      "exact": false,\n      "distance": 1.46\n    },\n    "cssName": null,\n    "formats": {\n      "hex": "#262c9a",\n      "rgb": "rgb(38 44 154)",\n      "rgba": "rgba(38, 44, 154, 1)",\n      "hsl": "hsl(237 60% 38%)",\n      "hsla": "hsla(237, 60%, 38%, 1)",\n      "hwb": "hwb(237 15% 40%)",\n      "hsv": "hsv(237 75% 60%)",\n      "lab": "lab(24.3 29.1 -61.8)",\n      "lch": "lch(24.3 68.3 295.2)",\n      "oklab": "oklab(0.372 0.006 -0.174)",\n      "oklch": "oklch(0.372 0.174 271.9)",\n      "cmyk": "cmyk(75% 71% 0% 40%)",\n      "name": "North Star Blue"\n    },\n    "channels": {\n      "rgb": {\n        "r": 38,\n        "g": 44,\n        "b": 154\n      },\n      "hsl": {\n        "h": 237,\n        "s": 60,\n        "l": 38\n      },\n      "hwb": {\n        "h": 237,\n        "w": 15,\n        "b": 40\n      },\n      "hsv": {\n        "h": 237,\n        "s": 75,\n        "v": 60\n      },\n      "lab": {\n        "l": 24.3,\n        "a": 29.1,\n        "b": -61.8\n      },\n      "lch": {\n        "l": 24.3,\n        "c": 68.3,\n        "h": 295.2\n      },\n      "oklab": {\n        "l": 0.372,\n        "a": 0.006,\n        "b": -0.174\n      },\n      "oklch": {\n        "l": 0.372,\n        "c": 0.174,\n        "h": 271.9\n      },\n      "cmyk": {\n        "c": 75,\n        "m": 71,\n        "y": 0,\n        "k": 40\n      }\n    }\n  },\n  "meta": {\n    "seed": "hello"\n  }\n}\n```\n\n## Transparency\n\nAdd `alpha` between 0 and 1, or `random`. The hex becomes eight digits and the CSS formats gain an alpha channel.\n\n```http\nGET /v1/color?format=rgba&alpha=0.5&seed=hello\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "hex": "#262c9a80",\n    "value": "rgba(38, 44, 154, 0.5)",\n    "format": "rgba",\n    "alpha": 0.5,\n    "name": {\n      "name": "North Star Blue",\n      "hex": "#223399",\n      "exact": false,\n      "distance": 1.46\n    },\n    "cssName": null\n  },\n  "meta": {\n    "seed": "hello"\n  }\n}\n```\n\n## What the API reads\n\nAnywhere a parameter takes a color (`base`, `fg`, `bg`, `color`) it accepts all of these, with or without a leading hash and in any letter case.\n\n| You send | Understood as |\n| --- | --- |\n| `f80`, `#f80`, `ff8800`, `#FF8800` | hex |\n| `ff880080` | hex with alpha |\n| `rgb(255 136 0)`, `rgb(255, 136, 0)` | rgb |\n| `hsl(32 100% 50%)` | hsl |\n| `hwb(32 0% 0%)` | hwb |\n| `lab(...)`, `lch(...)` | CIE Lab and LCH |\n| `oklab(...)`, `oklch(0.74 0.18 64)` | OKLab and OKLCH |\n| `hsv(32 100% 100%)`, `cmyk(0% 47% 100% 0%)` | hsv and cmyk |\n| `darkorange` | any CSS keyword |\n| `Casa del Mar` | any name from the 32,000 name list |\n\n> Colors outside the sRGB gamut, such as `oklch(0.7 0.4 150)`, are pulled in by reducing chroma while keeping lightness and hue. They are never clipped channel by channel, which would shift the hue.\n';

// src/generated/docs/formats.ts
var formats = {
  slug: "formats",
  title: "Formats",
  description: "Every color format the API writes, and every one it understands.",
  group: "Start",
  order: 2,
  html: html2,
  headings: [
    { level: 2, id: "what-the-api-writes", text: "What the API writes" },
    { level: 2, id: "every-format-at-once", text: "Every format at once" },
    { level: 2, id: "transparency", text: "Transparency" },
    { level: 2, id: "what-the-api-reads", text: "What the API reads" }
  ],
  markdown: markdown2
};

// src/generated/docs/colors-html.ts
var html3 = '<p><span class="endpoint"><span class="method">GET</span><code>/v1/color</code></span> returns one color. <span class="endpoint"><span class="method">GET</span><code>/v1/colors</code></span> returns up to 100.</p>\n<h2 id="how-the-randomness-works">How the randomness works</h2>\n<p>Colors are sampled in OKLCH and mapped into sRGB. Sampling in raw RGB gives a lot of muddy browns and greys. Sampling in OKLCH spreads results evenly across hues and keeps lightness and chroma where you can see them.</p>\n<p>By default lightness stays between 0.25 and 0.93, so you do not get near-black or near-white, and chroma leans vivid.</p>\n<h2 id="parameters">Parameters</h2>\n<table><thead><tr><th>Parameter</th><th>Default</th><th>Description</th></tr></thead><tbody><tr><td><code>format</code></td><td><code>hex</code></td><td>Output format. See <a href="/docs/formats">Formats</a>.</td></tr><tr><td><code>count</code></td><td><code>5</code></td><td><code>/v1/colors</code> only. 1 to 100.</td></tr><tr><td><code>alpha</code></td><td><code>1</code></td><td>0 to 1, or <code>random</code>.</td></tr><tr><td><code>seed</code></td><td>random</td><td>Makes the result repeatable.</td></tr><tr><td><code>quip</code></td><td><code>false</code></td><td>Adds a one-line opinion about the color.</td></tr><tr><td><code>hueMin</code>, <code>hueMax</code></td><td>0, 360</td><td>OKLCH hue in degrees.</td></tr><tr><td><code>lightnessMin</code>, <code>lightnessMax</code></td><td>0.25, 0.93</td><td>OKLCH lightness, 0 to 1.</td></tr><tr><td><code>chromaMin</code>, <code>chromaMax</code></td><td>0.02, 0.4</td><td>OKLCH chroma, 0 to 0.4.</td></tr></tbody></table>\n<h2 id="filtering">Filtering</h2>\n<p>Only blues, please:</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/colors?count=3&amp;hueMin=230&amp;hueMax=270&amp;format=oklch&amp;seed=blues</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> [</span></span>\n<span class="line"><span style="color:#6B6B6B">    {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#0f3b66"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch(0.348 0.089 251.7)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Lazulite"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#003e65"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.14</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#5d9de4"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch(0.684 0.125 252.3)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Perfect Days"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#49a0e7"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.68</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#2a55db"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch(0.508 0.21 265.5)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Chun-Li Blue"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#1559db"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.35</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    }</span></span>\n<span class="line"><span style="color:#6B6B6B">  ],</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "blues"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">count</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 3</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<p>A hue range can wrap. <code>hueMin=340&amp;hueMax=20</code> means reds and magentas.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/color?hueMin=340&amp;hueMax=20&amp;format=hsl&amp;seed=warm</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#900336"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hsl(338 96% 29%)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hsl"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Madrile\xF1o Maroon"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#8f003a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.79</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "warm"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<p>If you set one side of lightness or chroma, the other side opens to the full range instead of keeping the default band. Ask for <code>lightnessMin=0.8</code> and you get 0.8 to 1.</p>\n<aside class="callout callout--warn"><div class="callout__body"><p>Chroma is capped by what sRGB can show. At very high or very low lightness the cap is small, so <code>chromaMin=0.3</code> combined with <code>lightnessMin=0.95</code> gives the most chromatic color that exists there, not an error.</p></div></aside>\n<h2 id="opinions">Opinions</h2>\n<p><code>quip=true</code> adds a line about the color. The same color always gets the same line.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/color?quip=true&amp;seed=hello</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#262c9a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#262c9a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "North Star Blue"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#223399"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.46</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">quip</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Royalty, or a very ambitious gradient."</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hello"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>';

// src/generated/docs/colors-markdown.ts
var markdown3 = '# Random colors\n\n`GET /v1/color` returns one color. `GET /v1/colors` returns up to 100.\n\n## How the randomness works\n\nColors are sampled in OKLCH and mapped into sRGB. Sampling in raw RGB gives a lot of muddy browns and greys. Sampling in OKLCH spreads results evenly across hues and keeps lightness and chroma where you can see them.\n\nBy default lightness stays between 0.25 and 0.93, so you do not get near-black or near-white, and chroma leans vivid.\n\n## Parameters\n\n| Parameter | Default | Description |\n| --- | --- | --- |\n| `format` | `hex` | Output format. See [Formats](/docs/formats). |\n| `count` | `5` | `/v1/colors` only. 1 to 100. |\n| `alpha` | `1` | 0 to 1, or `random`. |\n| `seed` | random | Makes the result repeatable. |\n| `quip` | `false` | Adds a one-line opinion about the color. |\n| `hueMin`, `hueMax` | 0, 360 | OKLCH hue in degrees. |\n| `lightnessMin`, `lightnessMax` | 0.25, 0.93 | OKLCH lightness, 0 to 1. |\n| `chromaMin`, `chromaMax` | 0.02, 0.4 | OKLCH chroma, 0 to 0.4. |\n\n## Filtering\n\nOnly blues, please:\n\n```http\nGET /v1/colors?count=3&hueMin=230&hueMax=270&format=oklch&seed=blues\n```\n\nResponse (200):\n\n```json\n{\n  "data": [\n    {\n      "hex": "#0f3b66",\n      "value": "oklch(0.348 0.089 251.7)",\n      "format": "oklch",\n      "alpha": 1,\n      "name": {\n        "name": "Lazulite",\n        "hex": "#003e65",\n        "exact": false,\n        "distance": 1.14\n      },\n      "cssName": null\n    },\n    {\n      "hex": "#5d9de4",\n      "value": "oklch(0.684 0.125 252.3)",\n      "format": "oklch",\n      "alpha": 1,\n      "name": {\n        "name": "Perfect Days",\n        "hex": "#49a0e7",\n        "exact": false,\n        "distance": 1.68\n      },\n      "cssName": null\n    },\n    {\n      "hex": "#2a55db",\n      "value": "oklch(0.508 0.21 265.5)",\n      "format": "oklch",\n      "alpha": 1,\n      "name": {\n        "name": "Chun-Li Blue",\n        "hex": "#1559db",\n        "exact": false,\n        "distance": 1.35\n      },\n      "cssName": null\n    }\n  ],\n  "meta": {\n    "seed": "blues",\n    "count": 3\n  }\n}\n```\n\nA hue range can wrap. `hueMin=340&hueMax=20` means reds and magentas.\n\n```http\nGET /v1/color?hueMin=340&hueMax=20&format=hsl&seed=warm\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "hex": "#900336",\n    "value": "hsl(338 96% 29%)",\n    "format": "hsl",\n    "alpha": 1,\n    "name": {\n      "name": "Madrile\xF1o Maroon",\n      "hex": "#8f003a",\n      "exact": false,\n      "distance": 0.79\n    },\n    "cssName": null\n  },\n  "meta": {\n    "seed": "warm"\n  }\n}\n```\n\nIf you set one side of lightness or chroma, the other side opens to the full range instead of keeping the default band. Ask for `lightnessMin=0.8` and you get 0.8 to 1.\n\n> Chroma is capped by what sRGB can show. At very high or very low lightness the cap is small, so `chromaMin=0.3` combined with `lightnessMin=0.95` gives the most chromatic color that exists there, not an error.\n\n## Opinions\n\n`quip=true` adds a line about the color. The same color always gets the same line.\n\n```http\nGET /v1/color?quip=true&seed=hello\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "hex": "#262c9a",\n    "value": "#262c9a",\n    "format": "hex",\n    "alpha": 1,\n    "name": {\n      "name": "North Star Blue",\n      "hex": "#223399",\n      "exact": false,\n      "distance": 1.46\n    },\n    "cssName": null,\n    "quip": "Royalty, or a very ambitious gradient."\n  },\n  "meta": {\n    "seed": "hello"\n  }\n}\n```\n';

// src/generated/docs/colors.ts
var colors = {
  slug: "colors",
  title: "Random colors",
  description: "One color or a hundred, filtered by hue, lightness and chroma.",
  group: "Endpoints",
  order: 3,
  html: html3,
  headings: [
    { level: 2, id: "how-the-randomness-works", text: "How the randomness works" },
    { level: 2, id: "parameters", text: "Parameters" },
    { level: 2, id: "filtering", text: "Filtering" },
    { level: 2, id: "opinions", text: "Opinions" }
  ],
  markdown: markdown3
};

// src/generated/docs/palettes-html.1.ts
var part1 = '<p><span class="endpoint"><span class="method">GET</span><code>/v1/palette</code></span> builds a palette around an anchor color. Pass <code>base</code> to choose the anchor in any format, or leave it out for a random one.</p>\n<h2 id="types">Types</h2>\n<table><thead><tr><th><code>type</code></th><th>Size</th><th>What you get</th></tr></thead><tbody><tr><td><code>random</code></td><td><code>count</code></td><td>Independent random colors. With <code>base</code>, the first color is the base.</td></tr><tr><td><code>analogous</code></td><td><code>count</code></td><td>Neighbors on the hue wheel, 28 degrees apart.</td></tr><tr><td><code>monochrome</code></td><td><code>count</code></td><td>One hue from dark to light.</td></tr><tr><td><code>complementary</code></td><td>2</td><td>The base and its opposite.</td></tr><tr><td><code>split-complementary</code></td><td>3</td><td>The base and the two colors beside its opposite.</td></tr><tr><td><code>triadic</code></td><td>3</td><td>Three hues, 120 degrees apart.</td></tr><tr><td><code>tetradic</code></td><td>4</td><td>Four hues, 90 degrees apart.</td></tr></tbody></table>\n<p>Types with a fixed size ignore <code>count</code>.</p>\n<h2 id="example">Example</h2>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/palette?type=triadic&amp;base=%23ff8800&amp;format=hex&amp;seed=orange</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">type</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "triadic"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">base</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Mandarin Jelly"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">colors</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> [</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Mandarin Jelly"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#00debc"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#00debc"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Celestial Green"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#2ddfc1"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.15</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#a980fe"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#a980fe"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Purple Illusionist"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#a675fe"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 2.59</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      }</span></span>\n<span class="line"><span style="color:#6B6B6B">    ]</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "orange"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<h2 id="monochrome">Monochrome</h2>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/palette?type=monochrome&amp;count=5&amp;base=oklch(0.7%200.15%20150)&amp;format=hex&amp;seed=forest</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">type</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "monochrome"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">base</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#4cb86a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#4cb86a"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Forest Maid"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#52b963"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.99</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">colors</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> [</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#003312"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#003312"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Haunted Hills"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#003311"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.13</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#00662b"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#00662b"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Paradise Palms"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#006622"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.99</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#2b9b50"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#2b9b50"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Militant Vegan"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#229955"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.05</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#75cd89"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style=';

// src/generated/docs/palettes-html.2.ts
var part2 = '"color:#6B6B6B">:</span><span style="color:#A3400A"> "#75cd89"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Serengeti Green"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#77cc88"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.29</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#baffc7"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#baffc7"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Coastal Trim"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#bdffca"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.55</span></span>\n<span class="line"><span style="color:#6B6B6B">        },</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">      }</span></span>\n<span class="line"><span style="color:#6B6B6B">    ]</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "forest"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<p>Hue relationships are measured in OKLCH, so the colors look evenly spaced to people, not just to arithmetic. Chroma is reduced where a hue cannot reach it inside sRGB.</p>\n<h2 id="parameters">Parameters</h2>\n<p><code>type</code>, <code>count</code>, <code>base</code>, <code>format</code>, <code>seed</code>, <code>quip</code> and the hue, lightness and chroma filters from <a href="/docs/colors">Random colors</a>. The filters apply to the random anchor and to <code>random</code> palettes.</p>';

// src/generated/docs/palettes-html.ts
var html4 = part1 + part2;

// src/generated/docs/palettes-markdown.ts
var markdown4 = '# Palettes\n\n`GET /v1/palette` builds a palette around an anchor color. Pass `base` to choose the anchor in any format, or leave it out for a random one.\n\n## Types\n\n| `type` | Size | What you get |\n| --- | --- | --- |\n| `random` | `count` | Independent random colors. With `base`, the first color is the base. |\n| `analogous` | `count` | Neighbors on the hue wheel, 28 degrees apart. |\n| `monochrome` | `count` | One hue from dark to light. |\n| `complementary` | 2 | The base and its opposite. |\n| `split-complementary` | 3 | The base and the two colors beside its opposite. |\n| `triadic` | 3 | Three hues, 120 degrees apart. |\n| `tetradic` | 4 | Four hues, 90 degrees apart. |\n\nTypes with a fixed size ignore `count`.\n\n## Example\n\n```http\nGET /v1/palette?type=triadic&base=%23ff8800&format=hex&seed=orange\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "type": "triadic",\n    "base": {\n      "hex": "#ff8800",\n      "value": "#ff8800",\n      "format": "hex",\n      "alpha": 1,\n      "name": {\n        "name": "Mandarin Jelly",\n        "hex": "#ff8800",\n        "exact": true,\n        "distance": 0\n      },\n      "cssName": null\n    },\n    "colors": [\n      {\n        "hex": "#ff8800",\n        "value": "#ff8800",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Mandarin Jelly",\n          "hex": "#ff8800",\n          "exact": true,\n          "distance": 0\n        },\n        "cssName": null\n      },\n      {\n        "hex": "#00debc",\n        "value": "#00debc",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Celestial Green",\n          "hex": "#2ddfc1",\n          "exact": false,\n          "distance": 1.15\n        },\n        "cssName": null\n      },\n      {\n        "hex": "#a980fe",\n        "value": "#a980fe",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Purple Illusionist",\n          "hex": "#a675fe",\n          "exact": false,\n          "distance": 2.59\n        },\n        "cssName": null\n      }\n    ]\n  },\n  "meta": {\n    "seed": "orange"\n  }\n}\n```\n\n## Monochrome\n\n```http\nGET /v1/palette?type=monochrome&count=5&base=oklch(0.7%200.15%20150)&format=hex&seed=forest\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "type": "monochrome",\n    "base": {\n      "hex": "#4cb86a",\n      "value": "#4cb86a",\n      "format": "hex",\n      "alpha": 1,\n      "name": {\n        "name": "Forest Maid",\n        "hex": "#52b963",\n        "exact": false,\n        "distance": 0.99\n      },\n      "cssName": null\n    },\n    "colors": [\n      {\n        "hex": "#003312",\n        "value": "#003312",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Haunted Hills",\n          "hex": "#003311",\n          "exact": false,\n          "distance": 0.13\n        },\n        "cssName": null\n      },\n      {\n        "hex": "#00662b",\n        "value": "#00662b",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Paradise Palms",\n          "hex": "#006622",\n          "exact": false,\n          "distance": 0.99\n        },\n        "cssName": null\n      },\n      {\n        "hex": "#2b9b50",\n        "value": "#2b9b50",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Militant Vegan",\n          "hex": "#229955",\n          "exact": false,\n          "distance": 1.05\n        },\n        "cssName": null\n      },\n      {\n        "hex": "#75cd89",\n        "value": "#75cd89",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Serengeti Green",\n          "hex": "#77cc88",\n          "exact": false,\n          "distance": 0.29\n        },\n        "cssName": null\n      },\n      {\n        "hex": "#baffc7",\n        "value": "#baffc7",\n        "format": "hex",\n        "alpha": 1,\n        "name": {\n          "name": "Coastal Trim",\n          "hex": "#bdffca",\n          "exact": false,\n          "distance": 0.55\n        },\n        "cssName": null\n      }\n    ]\n  },\n  "meta": {\n    "seed": "forest"\n  }\n}\n```\n\nHue relationships are measured in OKLCH, so the colors look evenly spaced to people, not just to arithmetic. Chroma is reduced where a hue cannot reach it inside sRGB.\n\n## Parameters\n\n`type`, `count`, `base`, `format`, `seed`, `quip` and the hue, lightness and chroma filters from [Random colors](/docs/colors). The filters apply to the random anchor and to `random` palettes.\n';

// src/generated/docs/palettes.ts
var palettes = {
  slug: "palettes",
  title: "Palettes",
  description: "Harmony rules, monochrome ramps and random sets from any starting color.",
  group: "Endpoints",
  order: 4,
  html: html4,
  headings: [
    { level: 2, id: "types", text: "Types" },
    { level: 2, id: "example", text: "Example" },
    { level: 2, id: "monochrome", text: "Monochrome" },
    { level: 2, id: "parameters", text: "Parameters" }
  ],
  markdown: markdown4
};

// src/generated/docs/gradients-html.ts
var html5 = '<p><span class="endpoint"><span class="method">GET</span><code>/v1/gradient</code></span> returns a gradient as CSS and as stops.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/gradient?type=linear&amp;stops=3&amp;angle=135&amp;seed=sunrise</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">type</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "linear"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">angle</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 135</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">css</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "linear-gradient(in oklch 135deg, #e0a8c5 0%, #ccc2fb 50%, #c9e9ff 100%)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">cssFallback</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "linear-gradient(135deg, #e0a8c5 0%, #ccc2fb 50%, #c9e9ff 100%)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">stops</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> [</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">position</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">color</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#e0a8c5"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#e0a8c5"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Party Time"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#e3a9c4"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.59</span></span>\n<span class="line"><span style="color:#6B6B6B">          },</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">        }</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">position</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 50</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">color</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ccc2fb"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ccc2fb"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Innocent Snowdrop"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#d0c7ff"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.44</span></span>\n<span class="line"><span style="color:#6B6B6B">          },</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">        }</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">position</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 100</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">color</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#c9e9ff"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#c9e9ff"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Blue Java Banana"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#c1ebff"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">            "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1.03</span></span>\n<span class="line"><span style="color:#6B6B6B">          },</span></span>\n<span class="line"><span style="color:#6B6B6B">          "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">        }</span></span>\n<span class="line"><span style="color:#6B6B6B">      }</span></span>\n<span class="line"><span style="color:#6B6B6B">    ]</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "sunrise"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<h2 id="use-the-css-directly">Use the CSS directly</h2>\n<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabIndex="0"><code><span class="line"><span style="color:#6B6B6B">.</span><span style="color:#000000">hero </span><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#404040">  background</span><span style="color:#6B6B6B">:</span><span style="color:#000000;font-weight:bold"> linear-gradient</span><span style="color:#6B6B6B">(</span><span style="color:#6D28D9">135</span><span style="color:#0B5CAD;font-weight:bold">deg</span><span style="color:#6B6B6B">,</span><span style="color:#6B6B6B"> #</span><span style="color:#000000">1c9b6d </span><span style="color:#6D28D9">0</span><span style="color:#0B5CAD;font-weight:bold">%</span><span style="color:#6B6B6B">,</span><span style="color:#6B6B6B"> #</span><span style="color:#000000">3fb1e0 </span><span style="color:#6D28D9">50</span><span style="color:#0B5CAD;font-weight:bold">%</span><span style="color:#6B6B6B">,</span><span style="color:#6B6B6B"> #</span><span style="color:#000000">7a6cf0 </span><span style="color:#6D28D9">100</span><span style="color:#0B5CAD;font-weight:bold">%</span><span style="color:#6B6B6B">);</span></span>\n<span class="line"><span style="color:#404040">  background</span><span style="color:#6B6B6B">:</span><span style="color:#000000;font-weight:bold"> linear-gradient</span><span style="color:#6B6B6B">(</span><span style="color:#6B6B6B;font-weight:bold">in</span><span style="color:#000000"> oklch </span><span style="color:#6D28D9">135</span><span style="color:#0B5CAD;font-weight:bold">deg</span><span style="color:#6B6B6B">,</span><span style="color:#6B6B6B"> #</span><span style="color:#000000">1c9b6d </span><span style="color:#6D28D9">0</span><span style="color:#0B5CAD;font-weight:bold">%</span><span style="color:#6B6B6B">,</span><span style="color:#6B6B6B"> #</span><span style="color:#000000">3fb1e0 </span><span style="color:#6D28D9">50</span><span style="color:#0B5CAD;font-weight:bold">%</span><span style="color:#6B6B6B">,</span><span style="color:#6B6B6B"> #</span><span style="color:#000000">7a6cf0 </span><span style="color:#6D28D9">100</span><span style="color:#0B5CAD;font-weight:bold">%</span><span style="color:#6B6B6B">);</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre>\n<p><code>css</code> interpolates in OKLCH, which keeps midpoints bright instead of letting them go grey. <code>cssFallback</code> is the same gradient in default sRGB interpolation. Put the fallback first and the OKLCH one second: browsers that do not understand <code>in oklch</code> drop the second declaration.</p>\n<h2 id="parameters">Parameters</h2>\n<table><thead><tr><th>Parameter</th><th>Default</th><th>Description</th></tr></thead><tbody><tr><td><code>type</code></td><td><code>linear</code></td><td><code>linear</code>, <code>radial</code> or <code>conic</code>.</td></tr><tr><td><code>stops</code></td><td><code>3</code></td><td>2 to 6. Spaced evenly.</td></tr><tr><td><code>angle</code></td><td><code>135</code></td><td>Degrees. Direction for linear, start angle for conic, ignored by radial.</td></tr><tr><td><code>format</code></td><td><code>hex</code></td><td>Format of each stop&#39;s <code>value</code>. The CSS always uses hex.</td></tr><tr><td><code>seed</code></td><td>random</td><td>Makes the gradient repeatable.</td></tr></tbody></table>\n<p>The hue, lightness and chroma filters from <a href="/docs/colors">Random colors</a> shape the starting color.</p>';

// src/generated/docs/gradients-markdown.ts
var markdown5 = '# Gradients\n\n`GET /v1/gradient` returns a gradient as CSS and as stops.\n\n```http\nGET /v1/gradient?type=linear&stops=3&angle=135&seed=sunrise\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "type": "linear",\n    "angle": 135,\n    "css": "linear-gradient(in oklch 135deg, #e0a8c5 0%, #ccc2fb 50%, #c9e9ff 100%)",\n    "cssFallback": "linear-gradient(135deg, #e0a8c5 0%, #ccc2fb 50%, #c9e9ff 100%)",\n    "stops": [\n      {\n        "position": 0,\n        "color": {\n          "hex": "#e0a8c5",\n          "value": "#e0a8c5",\n          "format": "hex",\n          "alpha": 1,\n          "name": {\n            "name": "Party Time",\n            "hex": "#e3a9c4",\n            "exact": false,\n            "distance": 0.59\n          },\n          "cssName": null\n        }\n      },\n      {\n        "position": 50,\n        "color": {\n          "hex": "#ccc2fb",\n          "value": "#ccc2fb",\n          "format": "hex",\n          "alpha": 1,\n          "name": {\n            "name": "Innocent Snowdrop",\n            "hex": "#d0c7ff",\n            "exact": false,\n            "distance": 1.44\n          },\n          "cssName": null\n        }\n      },\n      {\n        "position": 100,\n        "color": {\n          "hex": "#c9e9ff",\n          "value": "#c9e9ff",\n          "format": "hex",\n          "alpha": 1,\n          "name": {\n            "name": "Blue Java Banana",\n            "hex": "#c1ebff",\n            "exact": false,\n            "distance": 1.03\n          },\n          "cssName": null\n        }\n      }\n    ]\n  },\n  "meta": {\n    "seed": "sunrise"\n  }\n}\n```\n\n## Use the CSS directly\n\n```css\n.hero {\n  background: linear-gradient(135deg, #1c9b6d 0%, #3fb1e0 50%, #7a6cf0 100%);\n  background: linear-gradient(in oklch 135deg, #1c9b6d 0%, #3fb1e0 50%, #7a6cf0 100%);\n}\n```\n\n`css` interpolates in OKLCH, which keeps midpoints bright instead of letting them go grey. `cssFallback` is the same gradient in default sRGB interpolation. Put the fallback first and the OKLCH one second: browsers that do not understand `in oklch` drop the second declaration.\n\n## Parameters\n\n| Parameter | Default | Description |\n| --- | --- | --- |\n| `type` | `linear` | `linear`, `radial` or `conic`. |\n| `stops` | `3` | 2 to 6. Spaced evenly. |\n| `angle` | `135` | Degrees. Direction for linear, start angle for conic, ignored by radial. |\n| `format` | `hex` | Format of each stop\'s `value`. The CSS always uses hex. |\n| `seed` | random | Makes the gradient repeatable. |\n\nThe hue, lightness and chroma filters from [Random colors](/docs/colors) shape the starting color.\n';

// src/generated/docs/gradients.ts
var gradients = {
  slug: "gradients",
  title: "Gradients",
  description: "Linear, radial and conic gradients as ready-to-paste CSS.",
  group: "Endpoints",
  order: 5,
  html: html5,
  headings: [
    { level: 2, id: "use-the-css-directly", text: "Use the CSS directly" },
    { level: 2, id: "parameters", text: "Parameters" }
  ],
  markdown: markdown5
};

// src/generated/docs/contrast-html.ts
var html6 = '<p><span class="endpoint"><span class="method">GET</span><code>/v1/contrast</code></span> has three modes, chosen by what you send.</p>\n<table><thead><tr><th>You send</th><th>You get</th></tr></thead><tbody><tr><td><code>fg</code> and <code>bg</code></td><td>A check of that pair. <code>generated</code> is <code>none</code>.</td></tr><tr><td><code>fg</code> or <code>bg</code></td><td>The other color, generated to meet the level.</td></tr><tr><td>neither</td><td>A random pair that meets the level.</td></tr></tbody></table>\n<h2 id="check-a-pair">Check a pair</h2>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/contrast?fg=%23141414&amp;bg=white&amp;seed=ink</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">foreground</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#141414"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#141414"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Sooty"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#141414"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">background</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ffffff"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ffffff"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "White"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ffffff"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "white"</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">generated</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "none"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">wcag</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">ratio</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 18.42</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aa</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aaLarge</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aaa</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aaaLarge</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">apca</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">lc</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 105.1</span></span>\n<span class="line"><span style="color:#6B6B6B">    }</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "ink"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<h2 id="find-a-text-color-for-a-background">Find a text color for a background</h2>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/contrast?bg=%23ff8800&amp;level=AA&amp;seed=button</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">foreground</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#12120c"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#12120c"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Sinister"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#12110e"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.65</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">background</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Mandarin Jelly"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">generated</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "foreground"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">wcag</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">ratio</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 7.85</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aa</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aaLarge</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aaa</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">aaaLarge</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">apca</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">lc</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 56.7</span></span>\n<span class="line"><span style="color:#6B6B6B">    }</span></span>\n<span class="line"><span style="color:#6B6B6B">  },</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">meta</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">seed</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "button"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<h2 id="levels">Levels</h2>\n<table><thead><tr><th><code>level</code></th><th>Minimum ratio</th><th>Meaning</th></tr></thead><tbody><tr><td><code>AA</code></td><td>4.5</td><td>Body text. The default.</td></tr><tr><td><code>AAA</code></td><td>7</td><td>Enhanced contrast.</td></tr><tr><td><code>AA-large</code></td><td>3</td><td>Large or bold text only.</td></tr></tbody></table>\n<p><code>minRatio</code> takes any value from 1 to 21 and overrides <code>level</code>.</p>\n<h2 id="what-is-reported">What is reported</h2>\n<p><code>wcag.ratio</code> is the WCAG 2 contrast ratio. The four booleans say whether it clears AA and AAA for normal and large text.</p>\n<p><code>apca.lc</code> is the APCA lightness contrast. Its sign tells you polarity: positive for dark text on a light background, negative for light on dark. As a rule of thumb, a magnitude of 60 is comfortable for body text.</p>\n<aside class="callout callout--warn"><div class="callout__body"><p>Some colors cannot reach every ratio against anything except black or white. A mid-grey cannot reach AAA against any other color. When that happens the API returns the best black or white and the booleans report the truth.</p></div></aside>';

// src/generated/docs/contrast-markdown.ts
var markdown6 = '# Contrast\n\n`GET /v1/contrast` has three modes, chosen by what you send.\n\n| You send | You get |\n| --- | --- |\n| `fg` and `bg` | A check of that pair. `generated` is `none`. |\n| `fg` or `bg` | The other color, generated to meet the level. |\n| neither | A random pair that meets the level. |\n\n## Check a pair\n\n```http\nGET /v1/contrast?fg=%23141414&bg=white&seed=ink\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "foreground": {\n      "hex": "#141414",\n      "value": "#141414",\n      "format": "hex",\n      "alpha": 1,\n      "name": {\n        "name": "Sooty",\n        "hex": "#141414",\n        "exact": true,\n        "distance": 0\n      },\n      "cssName": null\n    },\n    "background": {\n      "hex": "#ffffff",\n      "value": "#ffffff",\n      "format": "hex",\n      "alpha": 1,\n      "name": {\n        "name": "White",\n        "hex": "#ffffff",\n        "exact": true,\n        "distance": 0\n      },\n      "cssName": "white"\n    },\n    "generated": "none",\n    "wcag": {\n      "ratio": 18.42,\n      "aa": true,\n      "aaLarge": true,\n      "aaa": true,\n      "aaaLarge": true\n    },\n    "apca": {\n      "lc": 105.1\n    }\n  },\n  "meta": {\n    "seed": "ink"\n  }\n}\n```\n\n## Find a text color for a background\n\n```http\nGET /v1/contrast?bg=%23ff8800&level=AA&seed=button\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "foreground": {\n      "hex": "#12120c",\n      "value": "#12120c",\n      "format": "hex",\n      "alpha": 1,\n      "name": {\n        "name": "Sinister",\n        "hex": "#12110e",\n        "exact": false,\n        "distance": 0.65\n      },\n      "cssName": null\n    },\n    "background": {\n      "hex": "#ff8800",\n      "value": "#ff8800",\n      "format": "hex",\n      "alpha": 1,\n      "name": {\n        "name": "Mandarin Jelly",\n        "hex": "#ff8800",\n        "exact": true,\n        "distance": 0\n      },\n      "cssName": null\n    },\n    "generated": "foreground",\n    "wcag": {\n      "ratio": 7.85,\n      "aa": true,\n      "aaLarge": true,\n      "aaa": true,\n      "aaaLarge": true\n    },\n    "apca": {\n      "lc": 56.7\n    }\n  },\n  "meta": {\n    "seed": "button"\n  }\n}\n```\n\n## Levels\n\n| `level` | Minimum ratio | Meaning |\n| --- | --- | --- |\n| `AA` | 4.5 | Body text. The default. |\n| `AAA` | 7 | Enhanced contrast. |\n| `AA-large` | 3 | Large or bold text only. |\n\n`minRatio` takes any value from 1 to 21 and overrides `level`.\n\n## What is reported\n\n`wcag.ratio` is the WCAG 2 contrast ratio. The four booleans say whether it clears AA and AAA for normal and large text.\n\n`apca.lc` is the APCA lightness contrast. Its sign tells you polarity: positive for dark text on a light background, negative for light on dark. As a rule of thumb, a magnitude of 60 is comfortable for body text.\n\n> Some colors cannot reach every ratio against anything except black or white. A mid-grey cannot reach AAA against any other color. When that happens the API returns the best black or white and the booleans report the truth.\n';

// src/generated/docs/contrast.ts
var contrast = {
  slug: "contrast",
  title: "Contrast",
  description: "Generate accessible color pairs, or check one you already have.",
  group: "Endpoints",
  order: 6,
  html: html6,
  headings: [
    { level: 2, id: "check-a-pair", text: "Check a pair" },
    { level: 2, id: "find-a-text-color-for-a-background", text: "Find a text color for a background" },
    { level: 2, id: "levels", text: "Levels" },
    { level: 2, id: "what-is-reported", text: "What is reported" }
  ],
  markdown: markdown6
};

// src/generated/docs/convert-html.ts
var html7 = '<h2 id="convert">Convert</h2>\n<p><span class="endpoint"><span class="method">GET</span><code>/v1/convert</code></span> takes any color in any supported format and returns it in the one you ask for. <code>format</code> defaults to <code>all</code>.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/convert?color=darkorange&amp;format=oklch</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8c00"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch(0.751 0.179 58.3)"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "oklch"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Sun Crete"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8c00"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "darkorange"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<p>Input is parsed liberally: <code>f80</code>, <code>#F80</code>, <code>rgb(255 136 0)</code>, <code>oklch(0.7 0.15 150)</code>, <code>darkorange</code> and <code>Casa del Mar</code> all work. The full list is in <a href="/docs/formats">Formats</a>.</p>\n<p>When the color is exactly a CSS named color, <code>cssName</code> is set.</p>\n<h2 id="name">Name</h2>\n<p><span class="endpoint"><span class="method">GET</span><code>/v1/names</code></span> returns the nearest entries from a list of about 32,000 names, ranked by distance in OKLab.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/names?color=%23ff8800&amp;limit=3</code><span class="status status--ok">200</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">data</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">input</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">value</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">format</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hex"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">alpha</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Mandarin Jelly"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      "</span><span style="color:#404040">cssName</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> null</span></span>\n<span class="line"><span style="color:#6B6B6B">    },</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">matches</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> [</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Mandarin Jelly"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8800"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> true</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Autumn Glory"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8812"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.34</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">name</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "American Orange"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">hex</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "#ff8b00"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">exact</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#0B5CAD;font-weight:bold"> false</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">distance</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6D28D9"> 0.66</span></span>\n<span class="line"><span style="color:#6B6B6B">      }</span></span>\n<span class="line"><span style="color:#6B6B6B">    ]</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<p><code>distance</code> is the OKLab distance times 100. Below about 2 the two colors are hard to tell apart. <code>exact</code> is true when the hex matches the listed name exactly.</p>\n<h2 id="errors">Errors</h2>\n<p>A value that is not a color returns <code>400</code> with code <code>invalid_color</code>.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/convert?color=banana-ish</code><span class="status status--err">400</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">error</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">code</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "invalid_color"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">message</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">banana-ish</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A"> is not a color we recognize. Try #ff8800, rgb(255 136 0), oklch(0.74 0.18 64) or a name like darkorange."</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">details</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> [</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">param</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "color"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">message</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "unrecognized color"</span></span>\n<span class="line"><span style="color:#6B6B6B">      }</span></span>\n<span class="line"><span style="color:#6B6B6B">    ],</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">requestId</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "4f1c9a62-7d0e-4b8a-9c53-2e6f0a8d1b37"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>';

// src/generated/docs/convert-markdown.ts
var markdown7 = '# Convert and name\n\n## Convert\n\n`GET /v1/convert` takes any color in any supported format and returns it in the one you ask for. `format` defaults to `all`.\n\n```http\nGET /v1/convert?color=darkorange&format=oklch\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "hex": "#ff8c00",\n    "value": "oklch(0.751 0.179 58.3)",\n    "format": "oklch",\n    "alpha": 1,\n    "name": {\n      "name": "Sun Crete",\n      "hex": "#ff8c00",\n      "exact": true,\n      "distance": 0\n    },\n    "cssName": "darkorange"\n  }\n}\n```\n\nInput is parsed liberally: `f80`, `#F80`, `rgb(255 136 0)`, `oklch(0.7 0.15 150)`, `darkorange` and `Casa del Mar` all work. The full list is in [Formats](/docs/formats).\n\nWhen the color is exactly a CSS named color, `cssName` is set.\n\n## Name\n\n`GET /v1/names` returns the nearest entries from a list of about 32,000 names, ranked by distance in OKLab.\n\n```http\nGET /v1/names?color=%23ff8800&limit=3\n```\n\nResponse (200):\n\n```json\n{\n  "data": {\n    "input": {\n      "hex": "#ff8800",\n      "value": "#ff8800",\n      "format": "hex",\n      "alpha": 1,\n      "name": {\n        "name": "Mandarin Jelly",\n        "hex": "#ff8800",\n        "exact": true,\n        "distance": 0\n      },\n      "cssName": null\n    },\n    "matches": [\n      {\n        "name": "Mandarin Jelly",\n        "hex": "#ff8800",\n        "exact": true,\n        "distance": 0\n      },\n      {\n        "name": "Autumn Glory",\n        "hex": "#ff8812",\n        "exact": false,\n        "distance": 0.34\n      },\n      {\n        "name": "American Orange",\n        "hex": "#ff8b00",\n        "exact": false,\n        "distance": 0.66\n      }\n    ]\n  }\n}\n```\n\n`distance` is the OKLab distance times 100. Below about 2 the two colors are hard to tell apart. `exact` is true when the hex matches the listed name exactly.\n\n## Errors\n\nA value that is not a color returns `400` with code `invalid_color`.\n\n```http\nGET /v1/convert?color=banana-ish\n```\n\nResponse (400):\n\n```json\n{\n  "error": {\n    "code": "invalid_color",\n    "message": "\\"banana-ish\\" is not a color we recognize. Try #ff8800, rgb(255 136 0), oklch(0.74 0.18 64) or a name like darkorange.",\n    "details": [\n      {\n        "param": "color",\n        "message": "unrecognized color"\n      }\n    ],\n    "requestId": "4f1c9a62-7d0e-4b8a-9c53-2e6f0a8d1b37"\n  }\n}\n```\n';

// src/generated/docs/convert.ts
var convert = {
  slug: "convert",
  title: "Convert and name",
  description: "Turn any color into any format, and find its nearest names.",
  group: "Endpoints",
  order: 7,
  html: html7,
  headings: [
    { level: 2, id: "convert", text: "Convert" },
    { level: 2, id: "name", text: "Name" },
    { level: 2, id: "errors", text: "Errors" }
  ],
  markdown: markdown7
};

// src/generated/docs/seeds-and-caching-html.ts
var html8 = '<h2 id="seeds">Seeds</h2>\n<p>Every response from a random endpoint carries <code>meta.seed</code>. Send it back as <code>seed</code> and you get the same result, on any machine, any day.</p>\n<p>You can also invent your own seed. Any string from 1 to 128 characters works, and it is a good way to give every user or every record a stable color.</p>\n<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabIndex="0"><code><span class="line"><span style="color:#0B5CAD;font-weight:bold">const</span><span style="color:#000000"> userColor </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#0B5CAD;font-weight:bold"> await</span><span style="color:#000000;font-weight:bold"> fetch</span><span style="color:#6B6B6B">(</span><span style="color:#A3400A">`https://your-host/v1/color?seed=user-</span><span style="color:#6B6B6B">${</span><span style="color:#A3400A">user</span><span style="color:#6B6B6B">.</span><span style="color:#A3400A">id</span><span style="color:#6B6B6B">}</span><span style="color:#A3400A">`</span><span style="color:#6B6B6B">);</span></span></code></pre>\n<p>With the same seed, <code>/v1/colors</code> starts with the color <code>/v1/color</code> returns. Raising <code>count</code> adds colors to the end, it does not reshuffle the ones you had.</p>\n<aside class="callout callout--warn"><div class="callout__body"><p>Seeds are for repeatability, not secrecy. The generator is a small fast PRNG. Do not use it to make tokens or anything that has to be unguessable.</p></div></aside>\n<h2 id="caching">Caching</h2>\n<table><thead><tr><th>Request</th><th><code>Cache-Control</code></th></tr></thead><tbody><tr><td>Random, no seed</td><td><code>no-store</code></td></tr><tr><td>Seeded</td><td><code>public, max-age=3600, s-maxage=86400</code></td></tr><tr><td><code>/v1/convert</code>, <code>/v1/names</code></td><td><code>public, max-age=3600, s-maxage=86400</code></td></tr></tbody></table>\n<p>A seeded response can never change, so a CDN or browser can keep it. A random one must not be kept, or two people would get the same color. Seeded and conversion requests do count against your rate limit when they reach the origin, but a cache hit does not.</p>';

// src/generated/docs/seeds-and-caching-markdown.ts
var markdown8 = "# Seeds and caching\n\n## Seeds\n\nEvery response from a random endpoint carries `meta.seed`. Send it back as `seed` and you get the same result, on any machine, any day.\n\nYou can also invent your own seed. Any string from 1 to 128 characters works, and it is a good way to give every user or every record a stable color.\n\n```typescript\nconst userColor = await fetch(`https://your-host/v1/color?seed=user-${user.id}`);\n```\n\nWith the same seed, `/v1/colors` starts with the color `/v1/color` returns. Raising `count` adds colors to the end, it does not reshuffle the ones you had.\n\n> Seeds are for repeatability, not secrecy. The generator is a small fast PRNG. Do not use it to make tokens or anything that has to be unguessable.\n\n## Caching\n\n| Request | `Cache-Control` |\n| --- | --- |\n| Random, no seed | `no-store` |\n| Seeded | `public, max-age=3600, s-maxage=86400` |\n| `/v1/convert`, `/v1/names` | `public, max-age=3600, s-maxage=86400` |\n\nA seeded response can never change, so a CDN or browser can keep it. A random one must not be kept, or two people would get the same color. Seeded and conversion requests do count against your rate limit when they reach the origin, but a cache hit does not.\n";

// src/generated/docs/seeds-and-caching.ts
var seedsAndCaching = {
  slug: "seeds-and-caching",
  title: "Seeds and caching",
  description: "Repeatable results, and how responses are cached.",
  group: "Reference",
  order: 8,
  html: html8,
  headings: [
    { level: 2, id: "seeds", text: "Seeds" },
    { level: 2, id: "caching", text: "Caching" }
  ],
  markdown: markdown8
};

// src/generated/docs/errors-and-limits-html.ts
var html9 = '<h2 id="errors">Errors</h2>\n<p>Every failure has the same shape, and every response has an <code>X-Request-Id</code> header that matches <code>requestId</code> in the body. Quote it if you need help.</p>\n<figure class="example"><figcaption class="example__req"><span class="method">GET</span><code>/v1/color?format=banana&amp;hueMin=900</code><span class="status status--err">400</span></figcaption><div class="example__res"><pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#6B6B6B">{</span></span>\n<span class="line"><span style="color:#6B6B6B">  "</span><span style="color:#404040">error</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">code</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "invalid_query"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">message</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "format: Invalid option: expected one of </span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hex</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">rgb</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">rgba</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hsl</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hsla</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hwb</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hsv</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">lab</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">lch</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">oklab</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">oklch</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">cmyk</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">name</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">all</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">details</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#6B6B6B"> [</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">param</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "format"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">message</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Invalid option: expected one of </span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hex</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">rgb</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">rgba</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hsl</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hsla</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hwb</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">hsv</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">lab</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">lch</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">oklab</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">oklch</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">cmyk</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">name</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">|</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">all</span><span style="color:#0B5CAD;font-weight:bold">\\"</span><span style="color:#A3400A">"</span></span>\n<span class="line"><span style="color:#6B6B6B">      },</span></span>\n<span class="line"><span style="color:#6B6B6B">      {</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">param</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "hueMin"</span><span style="color:#6B6B6B">,</span></span>\n<span class="line"><span style="color:#6B6B6B">        "</span><span style="color:#404040">message</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "Too big: expected number to be &#x3C;=360"</span></span>\n<span class="line"><span style="color:#6B6B6B">      }</span></span>\n<span class="line"><span style="color:#6B6B6B">    ],</span></span>\n<span class="line"><span style="color:#6B6B6B">    "</span><span style="color:#404040">requestId</span><span style="color:#6B6B6B">"</span><span style="color:#6B6B6B">:</span><span style="color:#A3400A"> "4f1c9a62-7d0e-4b8a-9c53-2e6f0a8d1b37"</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre></div></figure>\n<table><thead><tr><th>Status</th><th><code>code</code></th><th>When</th></tr></thead><tbody><tr><td>400</td><td><code>invalid_query</code></td><td>A parameter is missing, out of range or not one of the allowed values. <code>details</code> lists each one.</td></tr><tr><td>400</td><td><code>invalid_color</code></td><td>A color parameter could not be parsed.</td></tr><tr><td>404</td><td><code>not_found</code></td><td>No such endpoint.</td></tr><tr><td>429</td><td><code>rate_limited</code></td><td>Too many requests.</td></tr><tr><td>500</td><td><code>internal_error</code></td><td>Our fault. It is logged and reported.</td></tr></tbody></table>\n<h2 id="rate-limits">Rate limits</h2>\n<p>Limits are per IP address, over a sliding one-minute window. The default is 60 requests a minute.</p>\n<p>Every response under <code>/v1</code> carries these headers:</p>\n<table><thead><tr><th>Header</th><th>Meaning</th></tr></thead><tbody><tr><td><code>RateLimit-Limit</code></td><td>Requests allowed per window.</td></tr><tr><td><code>RateLimit-Remaining</code></td><td>Requests left in this window.</td></tr><tr><td><code>RateLimit-Reset</code></td><td>Seconds until the window frees up.</td></tr><tr><td><code>Retry-After</code></td><td>On <code>429</code> only. Seconds to wait.</td></tr></tbody></table>\n<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabIndex="0"><code><span class="line"><span style="color:#0B5CAD;font-weight:bold">async</span><span style="color:#0B5CAD;font-weight:bold"> function</span><span style="color:#000000;font-weight:bold"> color</span><span style="color:#6B6B6B">()</span><span style="color:#6B6B6B;font-weight:bold">:</span><span style="color:#6D28D9"> Promise</span><span style="color:#6B6B6B">&lt;</span><span style="color:#6D28D9">string</span><span style="color:#6B6B6B">&gt;</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">  const</span><span style="color:#000000"> res </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#0B5CAD;font-weight:bold"> await</span><span style="color:#000000;font-weight:bold"> fetch</span><span style="color:#6B6B6B">(</span><span style="color:#A3400A">&#39;https://your-host/v1/color&#39;</span><span style="color:#6B6B6B">);</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">  if</span><span style="color:#6B6B6B"> (</span><span style="color:#000000">res</span><span style="color:#6B6B6B">.</span><span style="color:#000000">status </span><span style="color:#6B6B6B;font-weight:bold">===</span><span style="color:#6D28D9"> 429</span><span style="color:#6B6B6B">)</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">    const</span><span style="color:#000000"> wait </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#000000;font-weight:bold"> Number</span><span style="color:#6B6B6B">(</span><span style="color:#000000">res</span><span style="color:#6B6B6B">.</span><span style="color:#000000">headers</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">get</span><span style="color:#6B6B6B">(</span><span style="color:#A3400A">&#39;retry-after&#39;</span><span style="color:#6B6B6B">)</span><span style="color:#6B6B6B;font-weight:bold"> ??</span><span style="color:#6D28D9"> 1</span><span style="color:#6B6B6B">);</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">    await</span><span style="color:#0B5CAD;font-weight:bold"> new</span><span style="color:#6D28D9"> Promise</span><span style="color:#6B6B6B">((</span><span style="color:#000000">resolve</span><span style="color:#6B6B6B">)</span><span style="color:#0B5CAD;font-weight:bold"> =&gt;</span><span style="color:#000000;font-weight:bold"> setTimeout</span><span style="color:#6B6B6B">(</span><span style="color:#000000">resolve</span><span style="color:#6B6B6B">,</span><span style="color:#000000"> wait </span><span style="color:#6B6B6B;font-weight:bold">*</span><span style="color:#6D28D9"> 1000</span><span style="color:#6B6B6B">));</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">    return</span><span style="color:#000000;font-weight:bold"> color</span><span style="color:#6B6B6B">();</span></span>\n<span class="line"><span style="color:#6B6B6B">  }</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">  const</span><span style="color:#6B6B6B"> {</span><span style="color:#000000"> data </span><span style="color:#6B6B6B">}</span><span style="color:#6B6B6B;font-weight:bold"> =</span><span style="color:#0B5CAD;font-weight:bold"> await</span><span style="color:#000000"> res</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">json</span><span style="color:#6B6B6B">();</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">  return</span><span style="color:#000000"> data</span><span style="color:#6B6B6B">.</span><span style="color:#000000">hex</span><span style="color:#6B6B6B">;</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span></code></pre>\n<p>Need a lot of colors? Ask for them in one call. <code>/v1/colors?count=100</code> is one request.</p>';

// src/generated/docs/errors-and-limits-markdown.ts
var markdown9 = '# Errors and limits\n\n## Errors\n\nEvery failure has the same shape, and every response has an `X-Request-Id` header that matches `requestId` in the body. Quote it if you need help.\n\n```http\nGET /v1/color?format=banana&hueMin=900\n```\n\nResponse (400):\n\n```json\n{\n  "error": {\n    "code": "invalid_query",\n    "message": "format: Invalid option: expected one of \\"hex\\"|\\"rgb\\"|\\"rgba\\"|\\"hsl\\"|\\"hsla\\"|\\"hwb\\"|\\"hsv\\"|\\"lab\\"|\\"lch\\"|\\"oklab\\"|\\"oklch\\"|\\"cmyk\\"|\\"name\\"|\\"all\\"",\n    "details": [\n      {\n        "param": "format",\n        "message": "Invalid option: expected one of \\"hex\\"|\\"rgb\\"|\\"rgba\\"|\\"hsl\\"|\\"hsla\\"|\\"hwb\\"|\\"hsv\\"|\\"lab\\"|\\"lch\\"|\\"oklab\\"|\\"oklch\\"|\\"cmyk\\"|\\"name\\"|\\"all\\""\n      },\n      {\n        "param": "hueMin",\n        "message": "Too big: expected number to be <=360"\n      }\n    ],\n    "requestId": "4f1c9a62-7d0e-4b8a-9c53-2e6f0a8d1b37"\n  }\n}\n```\n\n| Status | `code` | When |\n| --- | --- | --- |\n| 400 | `invalid_query` | A parameter is missing, out of range or not one of the allowed values. `details` lists each one. |\n| 400 | `invalid_color` | A color parameter could not be parsed. |\n| 404 | `not_found` | No such endpoint. |\n| 429 | `rate_limited` | Too many requests. |\n| 500 | `internal_error` | Our fault. It is logged and reported. |\n\n## Rate limits\n\nLimits are per IP address, over a sliding one-minute window. The default is 60 requests a minute.\n\nEvery response under `/v1` carries these headers:\n\n| Header | Meaning |\n| --- | --- |\n| `RateLimit-Limit` | Requests allowed per window. |\n| `RateLimit-Remaining` | Requests left in this window. |\n| `RateLimit-Reset` | Seconds until the window frees up. |\n| `Retry-After` | On `429` only. Seconds to wait. |\n\n```typescript\nasync function color(): Promise<string> {\n  const res = await fetch(\'https://your-host/v1/color\');\n  if (res.status === 429) {\n    const wait = Number(res.headers.get(\'retry-after\') ?? 1);\n    await new Promise((resolve) => setTimeout(resolve, wait * 1000));\n    return color();\n  }\n  const { data } = await res.json();\n  return data.hex;\n}\n```\n\nNeed a lot of colors? Ask for them in one call. `/v1/colors?count=100` is one request.\n';

// src/generated/docs/errors-and-limits.ts
var errorsAndLimits = {
  slug: "errors-and-limits",
  title: "Errors and limits",
  description: "The error shape, every code, and how rate limiting works.",
  group: "Reference",
  order: 9,
  html: html9,
  headings: [
    { level: 2, id: "errors", text: "Errors" },
    { level: 2, id: "rate-limits", text: "Rate limits" }
  ],
  markdown: markdown9
};

// src/generated/docs/self-hosting-html.ts
var html10 = '<p>The whole service is one Hono app on the Node runtime. It has no database.</p>\n<h2 id="run-it-locally">Run it locally</h2>\n<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabIndex="0"><code><span class="line"><span style="color:#000000;font-weight:bold">pnpm</span><span style="color:#A3400A"> install</span></span>\n<span class="line"><span style="color:#000000;font-weight:bold">cp</span><span style="color:#A3400A"> .env.example</span><span style="color:#A3400A"> .env</span></span>\n<span class="line"><span style="color:#000000;font-weight:bold">pnpm</span><span style="color:#A3400A"> dev</span></span></code></pre>\n<p>Open <code>http://localhost:3000</code>. Locally the rate limiter runs in memory, which is fine for one process.</p>\n<h2 id="environment">Environment</h2>\n<p>Variables are validated with Zod when the app starts. A bad value stops the boot with a message that names it.</p>\n<table><thead><tr><th>Variable</th><th>Default</th><th>Notes</th></tr></thead><tbody><tr><td><code>PORT</code></td><td><code>3000</code></td><td>Local server port.</td></tr><tr><td><code>LOG_LEVEL</code></td><td><code>info</code></td><td>Pino level.</td></tr><tr><td><code>PUBLIC_URL</code></td><td><code>http://localhost:3000</code></td><td>Shown in the OpenAPI document and the docs.</td></tr><tr><td><code>UPSTASH_REDIS_REST_URL</code></td><td>none</td><td>Required in production.</td></tr><tr><td><code>UPSTASH_REDIS_REST_TOKEN</code></td><td>none</td><td>Required in production.</td></tr><tr><td><code>RATE_LIMIT_PER_MINUTE</code></td><td><code>60</code></td><td>Per IP.</td></tr><tr><td><code>TRUST_PROXY</code></td><td><code>true</code> on Vercel, otherwise <code>false</code></td><td>Read the client IP from <code>X-Forwarded-For</code>.</td></tr><tr><td><code>SENTRY_DSN</code></td><td>none</td><td>Optional error tracking.</td></tr></tbody></table>\n<h2 id="why-upstash-is-required-in-production">Why Upstash is required in production</h2>\n<p>Serverless instances do not share memory. An in-memory counter limits each warm instance separately, so a client that lands on ten instances gets ten times the limit. Production therefore refuses to start without Upstash Redis credentials.</p>\n<p>If Redis is unreachable at request time the limiter fails open: the request is served, and the error is logged and sent to Sentry. A color API is a worse thing to take down than to let a few extra requests through.</p>\n<aside class="callout callout--warn"><div class="callout__body"><p>Set <code>TRUST_PROXY</code> to <code>true</code> only behind a proxy that overwrites <code>X-Forwarded-For</code>, as Vercel does. Anywhere else the header is attacker-controlled and anyone could dodge the limit by changing it.</p></div></aside>\n<h2 id="deploy-to-vercel">Deploy to Vercel</h2>\n<ol>\n<li>Import the repository. The build command is <code>pnpm build:assets &amp;&amp; pnpm build:vercel</code>, set in <code>vercel.json</code>.</li>\n<li>Add the Upstash variables and <code>PUBLIC_URL</code>.</li>\n<li>Deploy. Static files in <code>public/</code> are served by the CDN, and every other path rewrites to the function built from <code>src/vercel.ts</code> into <code>api/index.js</code>, which is committed so Vercel detects it.</li>\n</ol>';

// src/generated/docs/self-hosting-markdown.ts
var markdown10 = "# Self-hosting\n\nThe whole service is one Hono app on the Node runtime. It has no database.\n\n## Run it locally\n\n```bash\npnpm install\ncp .env.example .env\npnpm dev\n```\n\nOpen `http://localhost:3000`. Locally the rate limiter runs in memory, which is fine for one process.\n\n## Environment\n\nVariables are validated with Zod when the app starts. A bad value stops the boot with a message that names it.\n\n| Variable | Default | Notes |\n| --- | --- | --- |\n| `PORT` | `3000` | Local server port. |\n| `LOG_LEVEL` | `info` | Pino level. |\n| `PUBLIC_URL` | `http://localhost:3000` | Shown in the OpenAPI document and the docs. |\n| `UPSTASH_REDIS_REST_URL` | none | Required in production. |\n| `UPSTASH_REDIS_REST_TOKEN` | none | Required in production. |\n| `RATE_LIMIT_PER_MINUTE` | `60` | Per IP. |\n| `TRUST_PROXY` | `true` on Vercel, otherwise `false` | Read the client IP from `X-Forwarded-For`. |\n| `SENTRY_DSN` | none | Optional error tracking. |\n\n## Why Upstash is required in production\n\nServerless instances do not share memory. An in-memory counter limits each warm instance separately, so a client that lands on ten instances gets ten times the limit. Production therefore refuses to start without Upstash Redis credentials.\n\nIf Redis is unreachable at request time the limiter fails open: the request is served, and the error is logged and sent to Sentry. A color API is a worse thing to take down than to let a few extra requests through.\n\n> Set `TRUST_PROXY` to `true` only behind a proxy that overwrites `X-Forwarded-For`, as Vercel does. Anywhere else the header is attacker-controlled and anyone could dodge the limit by changing it.\n\n## Deploy to Vercel\n\n1. Import the repository. The build command is `pnpm build:assets && pnpm build:vercel`, set in `vercel.json`.\n2. Add the Upstash variables and `PUBLIC_URL`.\n3. Deploy. Static files in `public/` are served by the CDN, and every other path rewrites to the function built from `src/vercel.ts` into `api/index.js`, which is committed so Vercel detects it.\n";

// src/generated/docs/self-hosting.ts
var selfHosting = {
  slug: "self-hosting",
  title: "Self-hosting",
  description: "Run your own copy locally or on Vercel.",
  group: "Reference",
  order: 10,
  html: html10,
  headings: [
    { level: 2, id: "run-it-locally", text: "Run it locally" },
    { level: 2, id: "environment", text: "Environment" },
    { level: 2, id: "why-upstash-is-required-in-production", text: "Why Upstash is required in production" },
    { level: 2, id: "deploy-to-vercel", text: "Deploy to Vercel" }
  ],
  markdown: markdown10
};

// src/generated/docs.ts
var DOCS = [quickstart, formats, colors, palettes, gradients, contrast, convert, seedsAndCaching, errorsAndLimits, selfHosting];

// src/web/github.ts
import { z as z4 } from "zod";
var REPO = "habibthadev/random-color-as-a-service";
var REPO_URL = `https://github.com/${REPO}`;
var RepoResponse = z4.object({ stargazers_count: z4.number().int().nonnegative() });
var FRESH_MS = 60 * 60 * 1e3;
var TIMEOUT_MS = 1500;
var cached2;
var inflight;
async function refresh(fetcher, now) {
  const token = getEnv().GITHUB_TOKEN;
  try {
    const res = await fetcher(`https://api.github.com/repos/${REPO}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "random-color-as-a-service",
        ...token ? { authorization: `Bearer ${token}` } : {}
      },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) throw new Error(`GitHub responded ${res.status}`);
    const parsed = RepoResponse.parse(await res.json());
    cached2 = { count: parsed.stargazers_count, at: now() };
  } catch (error) {
    getLogger().warn({ err: error }, "could not refresh GitHub star count");
    if (cached2) cached2 = { count: cached2.count, at: now() - FRESH_MS + 6e4 };
  }
}
async function warmStars(fetcher = fetch, now = Date.now) {
  if (getEnv().NODE_ENV === "test" && fetcher === fetch) return;
  const age = cached2 ? now() - cached2.at : Infinity;
  if (age < FRESH_MS) return;
  inflight ??= refresh(fetcher, now).finally(() => {
    inflight = void 0;
  });
  if (!cached2) await inflight;
}
function cachedStars() {
  return cached2?.count ?? null;
}
function formatStars(count) {
  if (count < 1e3) return String(count);
  const k = count / 1e3;
  return `${k >= 10 ? Math.round(k) : Math.round(k * 10) / 10}k`;
}

// src/web/docs-app.ts
import { OpenAPIHono as OpenAPIHono2 } from "@hono/zod-openapi";
import { pino as pino2 } from "pino";
var silent = pino2({ level: "silent" });
var docsApp = new OpenAPIHono2();
docsApp.use("*", async (c, next) => {
  c.set("requestId", "4f1c9a62-7d0e-4b8a-9c53-2e6f0a8d1b37");
  c.set("log", silent);
  await next();
});
docsApp.route("/", api);
docsApp.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json(
      errorBody(error.code, error.message, c.get("requestId"), error.details),
      error.status
    );
  }
  throw error;
});
async function exampleResponse(url) {
  const res = await docsApp.request(url);
  return { status: res.status, json: await res.json() };
}

// src/web/docs.tsx
import { raw } from "hono/html";

// src/generated/assets.ts
var ASSETS = {
  "geist.woff2": "/fonts/geist.19f9c92546.woff2",
  "source-sans-3.woff2": "/fonts/source-sans-3.19143dca07.woff2",
  "app.css": "/assets/app-96c50f2fe3.css",
  "boot.js": "/assets/boot-5LBF7PDM.js",
  "main.js": "/assets/main-3EFVM74D.js",
  "home.js": "/assets/home-64AARDN2.js",
  "reference.js": "/assets/reference-NR4LJG5H.js"
};

// src/generated/icons.ts
var ICONS = {
  add: "M450-450H230q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h220v-220q0-12.75 8.68-21.38 8.67-8.62 21.5-8.62 12.82 0 21.32 8.62 8.5 8.63 8.5 21.38v220h220q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H510v220q0 12.75-8.68 21.37-8.67 8.63-21.5 8.63-12.82 0-21.32-8.63-8.5-8.62-8.5-21.37v-220Z",
  api: "M480-375 375-480l105-105 105 105-105 105Zm-85-294-83-83 126-126q9-9 20-13t22-4q11 0 22 4t20 13l126 126-83 83-85-85-85 85ZM208-312 82-438q-9-9-13-20t-4-22q0-11 4-22t13-20l126-126 83 83-85 85 85 85-83 83Zm544 0-83-83 85-85-85-85 83-83 126 126q9 9 13 20t4 22q0 11-4 22t-13 20L752-312ZM438-82 312-208l83-83 85 85 85-85 83 83L522-82q-9 9-20 13t-22 4q-11 0-22-4t-20-13Z",
  arrow_back: "m274-450 227 227q9 9 9 21t-9 21q-9 9-21 9t-21-9L181-459q-5-5-7-10t-2-11q0-6 2-11t7-10l278-278q9-9 21-9t21 9q9 9 9 21t-9 21L274-510h496q13 0 21.5 8.5T800-480q0 13-8.5 21.5T770-450H274Z",
  arrow_forward: "M686-450H190q-13 0-21.5-8.5T160-480q0-13 8.5-21.5T190-510h496L459-737q-9-9-9-21t9-21q9-9 21-9t21 9l278 278q5 5 7 10t2 11q0 6-2 11t-7 10L501-181q-9 9-21 9t-21-9q-9-9-9-21t9-21l227-227Z",
  arrow_outward: "M654-658 263-267q-9 9-21 9t-21-9q-9-9-9-21t9-21l391-391H264q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h420q12.75 0 21.38 8.62Q714-742.75 714-730v420q0 12.75-8.68 21.37-8.67 8.63-21.5 8.63-12.82 0-21.32-8.63-8.5-8.62-8.5-21.37v-348Z",
  bolt: "m393-165 279-335H492l36-286-253 366h154l-36 255Zm-33-195H217q-18 0-26.5-16t2.5-31l338-488q8-11 20-15t24 1q12 5 19 16t5 24l-39 309h176q19 0 27 17t-4 32L388-66q-8 10-20.5 13T344-55q-11-5-17.5-16T322-95l38-265Zm113-115Z",
  casino: "M335.5-264.62q14.5-14.62 14.5-35.5 0-20.88-14.62-35.38-14.62-14.5-35.5-14.5-20.88 0-35.38 14.62-14.5 14.62-14.5 35.5 0 20.88 14.62 35.38 14.62 14.5 35.5 14.5 20.88 0 35.38-14.62Zm0-360q14.5-14.62 14.5-35.5 0-20.88-14.62-35.38-14.62-14.5-35.5-14.5-20.88 0-35.38 14.62-14.5 14.62-14.5 35.5 0 20.88 14.62 35.38 14.62 14.5 35.5 14.5 20.88 0 35.38-14.62Zm180 180q14.5-14.62 14.5-35.5 0-20.88-14.62-35.38-14.62-14.5-35.5-14.5-20.88 0-35.38 14.62-14.5 14.62-14.5 35.5 0 20.88 14.62 35.38 14.62 14.5 35.5 14.5 20.88 0 35.38-14.62Zm180 180q14.5-14.62 14.5-35.5 0-20.88-14.62-35.38-14.62-14.5-35.5-14.5-20.88 0-35.38 14.62-14.5 14.62-14.5 35.5 0 20.88 14.62 35.38 14.62 14.5 35.5 14.5 20.88 0 35.38-14.62Zm0-360q14.5-14.62 14.5-35.5 0-20.88-14.62-35.38-14.62-14.5-35.5-14.5-20.88 0-35.38 14.62-14.5 14.62-14.5 35.5 0 20.88 14.62 35.38 14.62 14.5 35.5 14.5 20.88 0 35.38-14.62ZM180-120q-24 0-42-18t-18-42v-600q0-24 18-42t42-18h600q24 0 42 18t18 42v600q0 24-18 42t-42 18H180Zm0-60h600v-600H180v600Zm0-600v600-600Z",
  check: "m378-332 363-363q9-9 21.5-9t21.5 9q9 9 9 21.5t-9 21.5L399-267q-9 9-21 9t-21-9L175-449q-9-9-8.5-21.5T176-492q9-9 21.5-9t21.5 9l159 160Z",
  check_circle: "m421-389-98-98q-9-9-22-9t-23 10q-9 9-9 22t9 22l122 123q9 9 21 9t21-9l239-239q10-10 10-23t-10-23q-10-9-23.5-8.5T635-603L421-389Zm59 309q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-83 31.5-156t86-127Q252-817 325-848.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 82-31.5 155T763-197.5q-54 54.5-127 86T480-80Zm0-60q142 0 241-99.5T820-480q0-142-99-241t-241-99q-141 0-240.5 99T140-480q0 141 99.5 240.5T480-140Zm0-340Z",
  close: "M480-438 270-228q-9 9-21 9t-21-9q-9-9-9-21t9-21l210-210-210-210q-9-9-9-21t9-21q9-9 21-9t21 9l210 210 210-210q9-9 21-9t21 9q9 9 9 21t-9 21L522-480l210 210q9 9 9 21t-9 21q-9 9-21 9t-21-9L480-438Z",
  code: "m166-482 176 176q9 9 8.5 21t-9.5 21q-9 9-21.5 9t-21.5-9L101-461q-5-5-7-10t-2-11q0-6 2-11t7-10l200-200q9-9 21.5-9t21.5 9q9 9 9 21.5t-9 21.5L166-482Zm628 0L618-658q-9-9-8.5-21t9.5-21q9-9 21.5-9t21.5 9l197 197q5 5 7 10t2 11q0 6-2 11t-7 10L659-261q-9 9-21 8.5t-21-9.5q-9-9-9-21.5t9-21.5l177-177Z",
  star: "m323-245 157-94 157 95-42-178 138-120-182-16-71-168-71 167-182 16 138 120-42 178Zm157-24L294-157q-8 5-17 4.5t-16-5.5q-7-5-10.5-13t-1.5-18l49-212-164-143q-8-7-9.5-15.5t.5-16.5q2-8 9-13.5t17-6.5l217-19 84-200q4-9 12-13.5t16-4.5q8 0 16 4.5t12 13.5l84 200 217 19q10 1 17 6.5t9 13.5q2 8 .5 16.5T826-544L662-401l49 212q2 10-1.5 18T699-158q-7 5-16 5.5t-17-4.5L480-269Zm0-206Z",
  content_copy: "M300-200q-24 0-42-18t-18-42v-560q0-24 18-42t42-18h440q24 0 42 18t18 42v560q0 24-18 42t-42 18H300Zm0-60h440v-560H300v560ZM180-80q-24 0-42-18t-18-42v-590q0-12.75 8.68-21.38 8.67-8.62 21.5-8.62 12.82 0 21.32 8.62 8.5 8.63 8.5 21.38v590h470q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32Q662.75-80 650-80H180Zm120-180v-560 560Z",
  contrast: "M324-111.5Q251-143 197-197t-85.5-127Q80-397 80-480t31.5-156Q143-709 197-763t127-85.5Q397-880 480-880t156 31.5Q709-817 763-763t85.5 127Q880-563 880-480t-31.5 156Q817-251 763-197t-127 85.5Q563-80 480-80t-156-31.5ZM500-140q137-10 228.5-106T820-480q0-138-91.5-234T500-820v680Z",
  description: "M349-250h262q12.75 0 21.38-8.68 8.62-8.67 8.62-21.5 0-12.82-8.62-21.32-8.63-8.5-21.38-8.5H349q-12.75 0-21.37 8.68-8.63 8.67-8.63 21.5 0 12.82 8.63 21.32 8.62 8.5 21.37 8.5Zm0-170h262q12.75 0 21.38-8.68 8.62-8.67 8.62-21.5 0-12.82-8.62-21.32-8.63-8.5-21.38-8.5H349q-12.75 0-21.37 8.68-8.63 8.67-8.63 21.5 0 12.82 8.63 21.32 8.62 8.5 21.37 8.5ZM220-80q-24 0-42-18t-18-42v-680q0-24 18-42t42-18h336q12.44 0 23.72 5T599-862l183 183q8 8 13 19.28 5 11.28 5 23.72v496q0 24-18 42t-42 18H220Zm331-584v-156H220v680h520v-494H581q-12.75 0-21.37-8.63Q551-651.25 551-664ZM220-820v186-186 680-680Z",
  gradient: "M437-438v-86h85v86h-85Zm-86 86v-86h86v86h-86Zm171 0v-86h86v86h-86Zm86-86v-86h86v86h-86Zm-342 0v-86h85v86h-85Zm-86 318q-24.75 0-42.37-17.63Q120-155.25 120-180v-600q0-24.75 17.63-42.38Q155.25-840 180-840h600q24.75 0 42.38 17.62Q840-804.75 840-780v600q0 24.75-17.62 42.37Q804.75-120 780-120H180Zm86-60h85v-86h-85v86Zm171 0h85v-86h-85v86Zm343 0v-86 86Zm-600-86h86v-86h85.33v86h85.34v-86H522v86h86v-86h86v86h86v-86h-86v-86h86v-342H180v342h86v86h-86v86Zm0 86v-600 600Zm600-258v86-86ZM608-266v86h86v-86h-86Z",
  key_off: "M792-83 497-377h-6q-31 73-88 105t-123 32q-100 0-170-70T40-480q0-66 35-125t102-91l-95-96q-9-9-9-21.5t9-21.5q9-9 22-9t22 9l709 710q9 9 9 21t-9 21q-9 9-21.5 9T792-83Zm152.5-376q-2.5 5-7.5 10L812-334q-5 4-9.5 6t-9.5 2q-5 0-9.5-1t-9.5-4l-69-50-23 17-43-43 67-48 83 61 84-78-51-51H522l-60-60h373q6 0 11 2t10 7l82 82q5 5 7 10.5t2 11.5q0 6-2.5 11ZM280-300q51 0 99.5-33.5T447-427l-59.5-59.5L335-539l-52.5-52.5L223-651q-64 22-93.5 71T100-480q0 75 52.5 127.5T280-300Zm-48-132q-20-20-20-48t20-48q20-20 48-20 29 0 48.5 20t19.5 48q0 28-20 48t-48 20q-28 0-48-20Z",
  keyboard_arrow_down: "M469-358q-5-2-10-7L261-563q-9-9-8.5-21.5T262-606q9-9 21.5-9t21.5 9l175 176 176-176q9-9 21-8.5t21 9.5q9 9 9 21.5t-9 21.5L501-365q-5 5-10 7t-11 2q-6 0-11-2Z",
  label: "M140-160q-24.75 0-42.37-17.63Q80-195.25 80-220v-520q0-24.75 17.63-42.38Q115.25-800 140-800h471q14.25 0 27 6.37 12.75 6.38 21 17.63l195 260q12 15.68 12 35.84Q866-460 854-444L660-184q-8.25 11.25-21 17.62-12.75 6.38-27 6.38H140Zm0-60h471l195-260-195-260H140v520Zm333-260Z",
  link: "M280-280q-83 0-141.5-58.5T80-480q0-83 58.5-141.5T280-680h140q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H280q-58.33 0-99.17 40.76-40.83 40.77-40.83 99Q140-422 180.83-381q40.84 41 99.17 41h140q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H280Zm75-170q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h250q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H355Zm185 170q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h140q58.33 0 99.17-40.76 40.83-40.77 40.83-99Q820-538 779.17-579q-40.84-41-99.17-41H540q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h140q83 0 141.5 58.5T880-480q0 83-58.5 141.5T680-280H540Z",
  lock_open: "M220-80q-24.75 0-42.37-17.63Q160-115.25 160-140v-434q0-24.75 17.63-42.38Q195.25-634 220-634h390v-96q0-54.17-37.92-92.08Q534.17-860 480-860q-47.6 0-83.3 30-35.7 30-44.7 75-2 11-11 18t-20.72 7Q307-730 299-740q-8-10-6-23 11-67 63.5-112T480-920q78.85 0 134.42 55.58Q670-808.85 670-730v96h70q24.75 0 42.38 17.62Q800-598.75 800-574v434q0 24.75-17.62 42.37Q764.75-80 740-80H220Zm0-60h520v-434H220v434Zm314.5-162.03Q557-324.06 557-355q0-30-22.67-54.5t-54.5-24.5q-31.83 0-54.33 24.5t-22.5 55q0 30.5 22.67 52.5t54.5 22q31.83 0 54.33-22.03ZM220-140v-434 434Z",
  menu: "M150-240q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h660q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H150Zm0-210q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h660q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H150Zm0-210q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h660q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H150Z",
  palette: "M480-80q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-85 32-158t87.5-127q55.5-54 130-84.5T489-880q79 0 150 26.5T763.5-780q53.5 47 85 111.5T880-527q0 108-63 170.5T650-294h-75q-18 0-31 14t-13 31q0 27 14.5 46t14.5 44q0 38-21 58.5T480-80Zm0-400Zm-198 11q15-15 15-35t-15-35q-15-15-35-15t-35 15q-15 15-15 35t15 35q15 15 35 15t35-15Zm126-170q15-15 15-35t-15-35q-15-15-35-15t-35 15q-15 15-15 35t15 35q15 15 35 15t35-15Zm214 0q15-15 15-35t-15-35q-15-15-35-15t-35 15q-15 15-15 35t15 35q15 15 35 15t35-15Zm131 170q15-15 15-35t-15-35q-15-15-35-15t-35 15q-15 15-15 35t15 35q15 15 35 15t35-15ZM480-140q11 0 15.5-4.5T500-159q0-14-14.5-26T471-238q0-46 30-81t76-35h73q76 0 123-44.5T820-527q0-132-100-212.5T489-820q-146 0-247.5 98.5T140-480q0 141 99.5 240.5T480-140Z",
  play_arrow: "M320-258v-450q0-14 9-22t21-8q4 0 8 1t8 3l354 226q7 5 10.5 11t3.5 14q0 8-3.5 14T720-458L366-232q-4 2-8 3t-8 1q-12 0-21-8t-9-22Zm60-225Zm0 171 269-171-269-171v342Z",
  public: "M324-111.5Q251-143 197-197t-85.5-127Q80-397 80-480t31.5-156Q143-709 197-763t127-85.5Q397-880 480-880t156 31.5Q709-817 763-763t85.5 127Q880-563 880-480t-31.5 156Q817-251 763-197t-127 85.5Q563-80 480-80t-156-31.5ZM437-141v-82q-35 0-59-26t-24-61v-44L149-559q-5 20-7 39.5t-2 39.5q0 130 84.5 227T437-141Zm294-108q44-48 66.5-107.5T820-480q0-106-58-192.5T607-799v18q0 35-24 61t-59 26h-87v87q0 17-13.5 28T393-568h-83v88h258q17 0 28 13t11 30v127h43q29 0 51 17t30 44Z",
  refresh: "M480-160q-133 0-226.5-93.5T160-480q0-133 93.5-226.5T480-800q85 0 149 34.5T740-671v-99q0-13 8.5-21.5T770-800q13 0 21.5 8.5T800-770v194q0 13-8.5 21.5T770-546H576q-13 0-21.5-8.5T546-576q0-13 8.5-21.5T576-606h138q-38-60-97-97t-137-37q-109 0-184.5 75.5T220-480q0 109 75.5 184.5T480-220q75 0 140-39.5T717-366q5-11 16.5-16.5t22.5-.5q12 5 16 16.5t-1 23.5q-39 84-117.5 133.5T480-160Z",
  schedule: "M513-492v-171q0-13-8.5-21.5T483-693q-13 0-21.5 8.5T453-663v183q0 6 2 11t6 10l144 149q9 10 22.5 9.5T650-310q9-9 9-22t-9-22L513-492ZM480-80q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-82 31.5-155t86-127.5Q252-817 325-848.5T480-880q82 0 155 31.5t127.5 86Q817-708 848.5-635T880-480q0 82-31.5 155t-86 127.5Q708-143 635-111.5T480-80Zm0-400Zm0 340q140 0 240-100t100-240q0-140-100-240T480-820q-140 0-240 100T140-480q0 140 100 240t240 100Z",
  shuffle: "M606-160q-13 0-21.5-8.5T576-190q0-13 8.5-21.5T606-220h90L543-372q-9-9-9-21t9-21q9-9 21.5-9.5T586-415l154 153v-91q0-13 8.5-21.5T770-383q13 0 21.5 8.5T800-353v163q0 13-8.5 21.5T770-160H606Zm-436-10q-9-9-9-21t9-21l528-528h-92q-13 0-21.5-8.5T576-770q0-13 8.5-21.5T606-800h164q13 0 21.5 8.5T800-770v163q0 13-8.5 21.5T770-577q-13 0-21.5-8.5T740-607v-90L212-169q-9 9-21 8.5t-21-9.5Zm-1-579q-9-9-9-21.5t9-21.5q9-9 21-9t21 9l205 205q9 9 9.5 21t-8.5 21q-9 9-21.5 9t-21.5-9L169-749Z",
  speed: "M473.5-303.5Q517-305 537-336l179-280q7-11-1.5-19.5T695-637L418-456q-30 20-32 64t21 67q23 23 66.5 21.5ZM478-799q45 0 94.5 12t97.5 39q11 7 15 19.31 4 12.31-4 23.5t-20.5 12.69Q648-691 636-697q-41-22-83.5-32T478-739q-140.48 0-239.24 100.22Q140-538.57 140-396.02 140-351 152.5-305q12.5 46 35.5 85h579q22-36 35-84t13-94q0-35-9-75.5T776-551q-7-11-5.5-24t12.5-20q10.64-8 23.32-4T825-583q23 45 35.5 89.5T875-404q2 60-12 113t-41 98q-12 23-25.5 28t-33.5 5H192q-17 0-33.5-8.5T134-193q-26-48-40-97.5T80-396q0-83 31.5-156.5t85.5-128Q251-735 323.68-767T478-799Zm-9 331Z",
  swap_horiz: "m194-323 100 100q9 9 9 21t-9 21q-9 9-21 9t-21-9L101-332q-5-5-7-10t-2-11q0-6 2-11t7-10l151-151q9-9 21-9t21 9q9 9 9 21t-9 21L194-383h286q13 0 21.5 8.5T510-353q0 13-8.5 21.5T480-323H194Zm572-254H480q-13 0-21.5-8.5T450-607q0-13 8.5-21.5T480-637h286L666-737q-9-9-9-21t9-21q9-9 21-9t21 9l151 151q5 5 7 10t2 11q0 6-2 11t-7 10L708-435q-9 9-21 9t-21-9q-9-9-9-21t9-21l100-100Z",
  sync_alt: "m194-281 98 98q9 9 9 21t-9 21q-9 9-21 9t-21-9L101-290q-5-5-7-10t-2-11q0-6 2-11t7-10l150-150q9-9 21-9t21 9q9 9 9 21t-9 21l-99 99h616q13 0 21.5 8.5T840-311q0 13-8.5 21.5T810-281H194Zm572-337H150q-13 0-21.5-8.5T120-648q0-13 8.5-21.5T150-678h616l-99-99q-9-9-9-21t9-21q9-9 21-9t21 9l150 150q5 5 7 10t2 11q0 6-2 11t-7 10L710-478q-9 9-21 9t-21-9q-9-9-9-21t9-21l98-98Z",
  terminal: "M140-160q-24 0-42-18t-18-42v-520q0-24 18-42t42-18h680q24 0 42 18t18 42v520q0 24-18 42t-42 18H140Zm0-60h680v-436H140v436Zm221-218-83-83q-9-9-8.5-21t9.5-21q9-9 21-9t21 9l104 104q9 9 9 21t-9 21L321-313q-9 9-21 9t-21-9q-9-9-9-21t9-21l82-83Zm159 150q-13 0-21.5-8.5T490-318q0-13 8.5-21.5T520-348h160q13 0 21.5 8.5T710-318q0 13-8.5 21.5T680-288H520Z",
  tune: "M435.5-128.63Q427-137.25 427-150v-165q0-12.75 8.68-21.38 8.67-8.62 21.5-8.62 12.82 0 21.32 8.62 8.5 8.63 8.5 21.38v53h323q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H487v52q0 12.75-8.68 21.37-8.67 8.63-21.5 8.63-12.82 0-21.32-8.63ZM150-202q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h187q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H150Zm165.5-174.63Q307-385.25 307-398v-52H150q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h157v-54q0-12.75 8.68-21.38 8.67-8.62 21.5-8.62 12.82 0 21.32 8.62 8.5 8.63 8.5 21.38v166q0 12.75-8.68 21.37-8.67 8.63-21.5 8.63-12.82 0-21.32-8.63ZM457-450q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h353q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H457Zm144.5-173.63Q593-632.25 593-645v-165q0-12.75 8.68-21.38 8.67-8.62 21.5-8.62 12.82 0 21.32 8.62 8.5 8.63 8.5 21.38v52h157q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H653v53q0 12.75-8.68 21.37-8.67 8.63-21.5 8.63-12.82 0-21.32-8.63ZM150-698q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h353q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5H150Z",
  data_object: "M600-160q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h90q21.25 0 35.63-14.38Q740-248.75 740-270v-100q0-37 22.5-66t57.5-40v-8q-35-10-57.5-39.5T740-590v-100q0-21.25-14.37-35.63Q711.25-740 690-740h-90q-12.75 0-21.37-8.68-8.63-8.67-8.63-21.5 0-12.82 8.63-21.32 8.62-8.5 21.37-8.5h90q45.83 0 77.92 32.08Q800-735.83 800-690v100q0 21.25 14.38 35.62Q828.75-540 850-540q12.75 0 21.38 8.65 8.62 8.64 8.62 21.42v60.15q0 12.78-8.62 21.28-8.63 8.5-21.38 8.5-21.25 0-35.62 14.37Q800-391.25 800-370v100q0 45.83-32.08 77.92Q735.83-160 690-160h-90Zm-330 0q-45.83 0-77.92-32.08Q160-224.17 160-270v-100q0-21.25-14.37-35.63Q131.25-420 110-420q-12.75 0-21.37-8.65Q80-437.29 80-450.07v-60.15q0-12.78 8.63-21.28Q97.25-540 110-540q21.25 0 35.63-14.38Q160-568.75 160-590v-100q0-45.83 32.08-77.92Q224.17-800 270-800h90q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5h-90q-21.25 0-35.62 14.37Q220-711.25 220-690v100q0 37-22.5 66.5T140-484v8q35 11 57.5 40t22.5 66v100q0 21.25 14.38 35.62Q248.75-220 270-220h90q12.75 0 21.38 8.68 8.62 8.67 8.62 21.5 0 12.82-8.62 21.32-8.63 8.5-21.38 8.5h-90Z",
  search: "M378-329q-108.16 0-183.08-75Q120-479 120-585t75-181q75-75 181.5-75t181 75Q632-691 632-584.85 632-542 618-502q-14 40-42 75l242 240q9 8.56 9 21.78T818-143q-9 9-22.22 9-13.22 0-21.78-9L533-384q-30 26-69.96 40.5Q423.08-329 378-329Zm-1-60q81.25 0 138.13-57.5Q572-504 572-585t-56.87-138.5Q458.25-781 377-781q-82.08 0-139.54 57.5Q180-666 180-585t57.46 138.5Q294.92-389 377-389Z"
};

// src/web/layout.tsx
import { jsx, jsxs } from "hono/jsx/jsx-runtime";
function Icon(props) {
  const size = props.size ?? 20;
  return /* @__PURE__ */ jsx(
    "svg",
    {
      class: "icon",
      width: size,
      height: size,
      viewBox: "0 -960 960 960",
      fill: "currentColor",
      "aria-hidden": "true",
      focusable: "false",
      children: /* @__PURE__ */ jsx("path", { d: ICONS[props.name] })
    }
  );
}
function BrandMark() {
  return /* @__PURE__ */ jsxs("svg", { class: "brand__mark", viewBox: "0 0 28 28", "aria-hidden": "true", children: [
    /* @__PURE__ */ jsx("rect", { width: "13", height: "13", rx: "4", style: "fill:#000" }),
    /* @__PURE__ */ jsx("rect", { x: "15", width: "13", height: "13", rx: "4", style: "fill:var(--tile-strong)" }),
    /* @__PURE__ */ jsx("rect", { y: "15", width: "13", height: "13", rx: "4", style: "fill:var(--tile-strong)" }),
    /* @__PURE__ */ jsx("rect", { x: "15", y: "15", width: "13", height: "13", rx: "6.5", style: "fill:#000" })
  ] });
}
var SITE = "Random Color as a Service";
function asset(name) {
  const url = ASSETS[name];
  if (!url) throw new Error(`Unknown asset ${name}. Run pnpm build:assets.`);
  return url;
}
function Layout(props) {
  const base = props.publicUrl.replace(/\/$/, "");
  const url = `${base}${props.path}`;
  const fullTitle = props.path === "/" ? `${SITE}: random colors over HTTP` : `${props.title} | ${SITE}`;
  return /* @__PURE__ */ jsxs("html", { lang: "en", children: [
    /* @__PURE__ */ jsxs("head", { children: [
      /* @__PURE__ */ jsx("meta", { charset: "utf-8" }),
      /* @__PURE__ */ jsx("meta", { name: "viewport", content: "width=device-width, initial-scale=1" }),
      /* @__PURE__ */ jsx("title", { children: fullTitle }),
      /* @__PURE__ */ jsx("meta", { name: "description", content: props.description }),
      /* @__PURE__ */ jsx("meta", { name: "theme-color", content: "#ffffff" }),
      props.noindex ? /* @__PURE__ */ jsx("meta", { name: "robots", content: "noindex" }) : null,
      /* @__PURE__ */ jsx("link", { rel: "canonical", href: url }),
      /* @__PURE__ */ jsx("link", { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }),
      /* @__PURE__ */ jsx("link", { rel: "alternate", type: "text/plain", href: "/llms.txt", title: "llms.txt" }),
      props.markdownHref ? /* @__PURE__ */ jsx("link", { rel: "alternate", type: "text/markdown", href: props.markdownHref }) : null,
      /* @__PURE__ */ jsx("meta", { property: "og:type", content: "website" }),
      /* @__PURE__ */ jsx("meta", { property: "og:site_name", content: SITE }),
      /* @__PURE__ */ jsx("meta", { property: "og:title", content: fullTitle }),
      /* @__PURE__ */ jsx("meta", { property: "og:description", content: props.description }),
      /* @__PURE__ */ jsx("meta", { property: "og:url", content: url }),
      /* @__PURE__ */ jsx("meta", { property: "og:image", content: `${base}/og.png` }),
      /* @__PURE__ */ jsx("meta", { property: "og:image:width", content: "1200" }),
      /* @__PURE__ */ jsx("meta", { property: "og:image:height", content: "630" }),
      /* @__PURE__ */ jsx(
        "meta",
        {
          property: "og:image:alt",
          content: "Random Color as a Service. Random colors over HTTP, in every format."
        }
      ),
      /* @__PURE__ */ jsx("meta", { name: "twitter:card", content: "summary_large_image" }),
      /* @__PURE__ */ jsx(
        "link",
        {
          rel: "preload",
          href: asset("geist.woff2"),
          as: "font",
          type: "font/woff2",
          crossorigin: "anonymous"
        }
      ),
      /* @__PURE__ */ jsx(
        "link",
        {
          rel: "preload",
          href: asset("source-sans-3.woff2"),
          as: "font",
          type: "font/woff2",
          crossorigin: "anonymous"
        }
      ),
      /* @__PURE__ */ jsx("link", { rel: "stylesheet", href: asset("app.css") }),
      /* @__PURE__ */ jsx("script", { src: asset("boot.js") })
    ] }),
    /* @__PURE__ */ jsxs("body", { children: [
      /* @__PURE__ */ jsx("a", { class: "skip-link", href: "#main", children: "Skip to content" }),
      /* @__PURE__ */ jsx(Header, { current: props.current }),
      /* @__PURE__ */ jsx("main", { id: "main", children: props.children }),
      /* @__PURE__ */ jsx(Footer, {}),
      /* @__PURE__ */ jsx("script", { type: "module", src: asset("main.js") }),
      (props.scripts ?? []).map((name) => /* @__PURE__ */ jsx("script", { type: "module", src: asset(name) }))
    ] })
  ] });
}
var NAV = [
  { key: "docs", href: "/docs/quickstart", label: "Docs" },
  { key: "reference", href: "/reference", label: "API reference" }
];
function GitHubMark(props) {
  const size = props.size ?? 18;
  return /* @__PURE__ */ jsx("svg", { class: "icon", width: size, height: size, viewBox: "0 0 16 16", "aria-hidden": "true", children: /* @__PURE__ */ jsx(
    "path",
    {
      fill: "currentColor",
      d: "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
    }
  ) });
}
function StarCount() {
  const stars = cachedStars();
  if (stars === null) return null;
  return /* @__PURE__ */ jsxs("span", { class: "gh__stars", "aria-label": `${stars} stars`, children: [
    /* @__PURE__ */ jsx(Icon, { name: "star", size: 14 }),
    formatStars(stars)
  ] });
}
function GitHubLink(props) {
  return /* @__PURE__ */ jsxs(
    "a",
    {
      class: props.class,
      href: REPO_URL,
      rel: "noopener",
      "aria-label": "Random Color as a Service on GitHub",
      children: [
        /* @__PURE__ */ jsx(GitHubMark, {}),
        /* @__PURE__ */ jsx("span", { class: "gh__text", children: "GitHub" }),
        /* @__PURE__ */ jsx(StarCount, {})
      ]
    }
  );
}
function Header(props) {
  return /* @__PURE__ */ jsxs("header", { class: "site-header", children: [
    /* @__PURE__ */ jsxs("div", { class: "container nav", children: [
      /* @__PURE__ */ jsxs("a", { class: "brand", href: "/", children: [
        /* @__PURE__ */ jsx(BrandMark, {}),
        /* @__PURE__ */ jsx("span", { class: "brand__name", children: "Random Color as a Service" }),
        /* @__PURE__ */ jsx("span", { class: "brand__short", children: "RCaaS" })
      ] }),
      /* @__PURE__ */ jsxs("nav", { class: "nav__links", "aria-label": "Primary", children: [
        NAV.map((item) => /* @__PURE__ */ jsx(
          "a",
          {
            class: "nav__link",
            href: item.href,
            "aria-current": props.current === item.key ? "page" : void 0,
            children: item.label
          }
        )),
        /* @__PURE__ */ jsx("a", { class: "nav__link", href: "/openapi.json", children: "OpenAPI" })
      ] }),
      /* @__PURE__ */ jsx(GitHubLink, { class: "gh nav__gh" }),
      /* @__PURE__ */ jsx("a", { class: "btn btn--ink btn--sm nav__cta", href: "/reference#get-v1-color", children: "Try the API" }),
      /* @__PURE__ */ jsx(
        "button",
        {
          class: "nav__toggle",
          type: "button",
          "aria-expanded": "false",
          "aria-controls": "menu",
          "aria-label": "Open menu",
          children: /* @__PURE__ */ jsx(Icon, { name: "menu", size: 26 })
        }
      )
    ] }),
    /* @__PURE__ */ jsxs("nav", { class: "menu", id: "menu", "aria-label": "Mobile", hidden: true, children: [
      NAV.map((item) => /* @__PURE__ */ jsxs("a", { href: item.href, children: [
        item.label,
        /* @__PURE__ */ jsx(Icon, { name: "arrow_forward" })
      ] })),
      /* @__PURE__ */ jsxs("a", { href: "/openapi.json", children: [
        "OpenAPI document",
        /* @__PURE__ */ jsx(Icon, { name: "arrow_outward" })
      ] }),
      /* @__PURE__ */ jsxs("a", { href: REPO_URL, rel: "noopener", children: [
        /* @__PURE__ */ jsxs("span", { class: "gh__label", children: [
          /* @__PURE__ */ jsx(GitHubMark, { size: 20 }),
          "GitHub",
          /* @__PURE__ */ jsx(StarCount, {})
        ] }),
        /* @__PURE__ */ jsx(Icon, { name: "arrow_outward" })
      ] })
    ] })
  ] });
}
function Footer() {
  return /* @__PURE__ */ jsx("footer", { class: "site-footer", children: /* @__PURE__ */ jsxs("div", { class: "container", children: [
    /* @__PURE__ */ jsxs("div", { class: "footer__grid", children: [
      /* @__PURE__ */ jsxs("div", { class: "footer__brand", children: [
        /* @__PURE__ */ jsxs("a", { class: "brand", href: "/", children: [
          /* @__PURE__ */ jsx(BrandMark, {}),
          /* @__PURE__ */ jsx("span", { children: "Random Color as a Service" })
        ] }),
        /* @__PURE__ */ jsx("p", { children: "Random colors over HTTP. Free to use, with limits that are written down." })
      ] }),
      /* @__PURE__ */ jsxs("div", { class: "footer__cols", children: [
        /* @__PURE__ */ jsxs("nav", { class: "footer__col", "aria-label": "Learn", children: [
          /* @__PURE__ */ jsx("h2", { children: "Learn" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/quickstart", children: "Quickstart" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/formats", children: "Formats" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/seeds-and-caching", children: "Seeds and caching" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/errors-and-limits", children: "Errors and limits" })
        ] }),
        /* @__PURE__ */ jsxs("nav", { class: "footer__col", "aria-label": "Endpoints", children: [
          /* @__PURE__ */ jsx("h2", { children: "Endpoints" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/colors", children: "Random colors" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/palettes", children: "Palettes" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/gradients", children: "Gradients" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/contrast", children: "Contrast" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/convert", children: "Convert and name" })
        ] }),
        /* @__PURE__ */ jsxs("nav", { class: "footer__col", "aria-label": "Build", children: [
          /* @__PURE__ */ jsx("h2", { children: "Build" }),
          /* @__PURE__ */ jsx("a", { href: "/reference", children: "API reference" }),
          /* @__PURE__ */ jsx("a", { href: "/openapi.json", children: "OpenAPI document" }),
          /* @__PURE__ */ jsx("a", { href: "/docs/self-hosting", children: "Self-hosting" }),
          /* @__PURE__ */ jsx("a", { href: "/health", children: "Status" })
        ] })
      ] })
    ] }),
    /* @__PURE__ */ jsxs("div", { class: "footer__legal", children: [
      /* @__PURE__ */ jsx("span", { children: "Color names from the color-name-list project, MIT license. Icons from Material Symbols, Apache 2.0." }),
      /* @__PURE__ */ jsx("span", { children: "Fonts: Geist and Source Sans 3, SIL Open Font License." })
    ] }),
    /* @__PURE__ */ jsxs("div", { class: "footer__credit", children: [
      /* @__PURE__ */ jsxs("span", { children: [
        "Built by",
        " ",
        /* @__PURE__ */ jsx("a", { href: "https://www.habibthadev.tech/", target: "_blank", rel: "noopener", children: "habibthadev" })
      ] }),
      /* @__PURE__ */ jsx(GitHubLink, { class: "gh gh--footer" })
    ] })
  ] }) });
}

// src/web/docs.tsx
import { jsx as jsx2, jsxs as jsxs2 } from "hono/jsx/jsx-runtime";
var GROUP_ORDER = ["Start", "Endpoints", "Reference"];
var NAV_GROUPS = GROUP_ORDER.map((name) => ({
  name,
  pages: DOCS.filter((p) => p.group === name)
}));
var htmlCache = /* @__PURE__ */ new Map();
function substitutedHtml(page, publicUrl) {
  const base = publicUrl.replace(/\/$/, "");
  const key = `${base}|${page.slug}`;
  let hit = htmlCache.get(key);
  if (hit === void 0) {
    hit = page.html.replaceAll("https://your-host", base);
    htmlCache.set(key, hit);
  }
  return hit;
}
function DocsNav(props) {
  return /* @__PURE__ */ jsxs2("details", { class: "docs__menu", id: "docs-menu", children: [
    /* @__PURE__ */ jsxs2("summary", { children: [
      "Documentation",
      /* @__PURE__ */ jsx2(Icon, { name: "keyboard_arrow_down", size: 22 })
    ] }),
    /* @__PURE__ */ jsxs2("div", { children: [
      NAV_GROUPS.map((g) => /* @__PURE__ */ jsxs2("div", { class: "nav-group", children: [
        /* @__PURE__ */ jsx2("h2", { children: g.name }),
        g.pages.map((p) => /* @__PURE__ */ jsx2(
          "a",
          {
            class: "nav-item",
            href: `/docs/${p.slug}`,
            "aria-current": p.slug === props.current ? "page" : void 0,
            children: p.title
          }
        ))
      ] })),
      /* @__PURE__ */ jsxs2("div", { class: "nav-group", children: [
        /* @__PURE__ */ jsx2("h2", { children: "Try it" }),
        /* @__PURE__ */ jsx2("a", { class: "nav-item", href: "/reference", children: "API reference" })
      ] })
    ] })
  ] });
}
function DocsPageView(props) {
  const { page, pages } = props;
  const i = pages.findIndex((p) => p.slug === page.slug);
  const prev = pages[i - 1];
  const next = pages[i + 1];
  const html12 = substitutedHtml(page, props.publicUrl);
  const toc = page.headings.filter((h) => h.level === 2 || h.level === 3);
  return /* @__PURE__ */ jsx2(
    Layout,
    {
      title: page.title,
      description: page.description,
      path: `/docs/${page.slug}`,
      publicUrl: props.publicUrl,
      current: "docs",
      markdownHref: `/docs/${page.slug}.md`,
      children: /* @__PURE__ */ jsxs2("div", { class: `container docs${toc.length > 1 ? " docs--toc" : ""}`, children: [
        /* @__PURE__ */ jsx2("aside", { class: "docs__nav", "aria-label": "Documentation", children: /* @__PURE__ */ jsx2(DocsNav, { current: page.slug }) }),
        /* @__PURE__ */ jsxs2("article", { class: "docs__main", children: [
          /* @__PURE__ */ jsxs2("div", { class: "prose", children: [
            /* @__PURE__ */ jsx2("h1", { class: "doc-title", children: page.title }),
            /* @__PURE__ */ jsx2("p", { class: "doc-lede", children: page.description }),
            raw(html12)
          ] }),
          /* @__PURE__ */ jsxs2("nav", { class: "pager", "aria-label": "Previous and next", children: [
            prev ? /* @__PURE__ */ jsxs2("a", { class: "prev", href: `/docs/${prev.slug}`, children: [
              /* @__PURE__ */ jsxs2("small", { children: [
                /* @__PURE__ */ jsx2(Icon, { name: "arrow_back", size: 16 }),
                " Previous"
              ] }),
              /* @__PURE__ */ jsx2("span", { children: prev.title })
            ] }) : /* @__PURE__ */ jsx2("span", {}),
            next ? /* @__PURE__ */ jsxs2("a", { class: "next", href: `/docs/${next.slug}`, children: [
              /* @__PURE__ */ jsxs2("small", { children: [
                "Next ",
                /* @__PURE__ */ jsx2(Icon, { name: "arrow_forward", size: 16 })
              ] }),
              /* @__PURE__ */ jsx2("span", { children: next.title })
            ] }) : null
          ] })
        ] }),
        toc.length > 1 ? /* @__PURE__ */ jsxs2("nav", { class: "toc", "aria-label": "On this page", children: [
          /* @__PURE__ */ jsx2("h2", { children: "On this page" }),
          toc.map((h) => /* @__PURE__ */ jsx2("a", { href: `#${h.id}`, "data-depth": String(h.level), children: h.text }))
        ] }) : null
      ] })
    }
  );
}

// src/web/home.tsx
import { raw as raw3 } from "hono/html";

// src/lib/json-html.ts
var HTML_ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;"
};
function escapeHtml(text) {
  return text.replace(/[&<>"]/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}
var HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;
var punct = (s) => `<span class="j-punct">${s}</span>`;
function jsonToHtml(value, depth = 0) {
  const pad = "  ".repeat(depth);
  const padIn = "  ".repeat(depth + 1);
  if (value === null) return '<span class="j-lit">null</span>';
  if (typeof value === "string") {
    const swatch = HEX.test(value) ? `<i class="j-sw" style="--c:${value}"></i>` : "";
    return `${swatch}<span class="j-str">${escapeHtml(JSON.stringify(value))}</span>`;
  }
  if (typeof value === "number") return `<span class="j-num">${value}</span>`;
  if (typeof value === "boolean") return `<span class="j-lit">${value}</span>`;
  if (Array.isArray(value)) {
    if (value.length === 0) return punct("[]");
    const items = value.map((v) => padIn + jsonToHtml(v, depth + 1));
    return `${punct("[")}
${items.join(`${punct(",")}
`)}
${pad}${punct("]")}`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return punct("{}");
    const lines = entries.map(
      ([k, v]) => `${padIn}<span class="j-key">${escapeHtml(JSON.stringify(k))}</span>${punct(":")} ${jsonToHtml(v, depth + 1)}`
    );
    return `${punct("{")}
${lines.join(`${punct(",")}
`)}
${pad}${punct("}")}`;
  }
  return "";
}

// src/web/home-content.ts
var DEMO_FORMATS = [
  "hex",
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "hwb",
  "hsv",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "cmyk",
  "name"
];
var FAQ = [
  {
    q: "Is it free?",
    a: "Yes. There is no signup, no key and no paid tier. The only limit is a per-IP rate limit, and every response tells you where you stand."
  },
  {
    q: "Are the colors actually random?",
    a: "They are sampled in OKLCH and mapped into sRGB, so hues are spread evenly and you do not get a pile of muddy browns. Add a <code>seed</code> and the same seed always gives the same colors."
  },
  {
    q: "How do I get the same color again?",
    a: "Every response includes the seed it used. Send it back as <code>seed</code>. You can also invent your own, for example <code>seed=user-42</code>, to give every record a stable color."
  },
  {
    q: "Which formats can it return?",
    a: "Hex, RGB, RGBA, HSL, HSLA, HWB, HSV, Lab, LCH, OKLab, OKLCH, CMYK and the nearest color name from a list of about 32,000. Use <code>format=all</code> to get every one at once."
  },
  {
    q: "Can I call it from the browser?",
    a: "Yes. CORS is open on every <code>/v1</code> endpoint, so a plain <code>fetch</code> works from any origin."
  },
  {
    q: "What is the rate limit?",
    a: "The default is 60 requests a minute per IP. Responses carry <code>RateLimit-Remaining</code> and <code>RateLimit-Reset</code>, and a 429 carries <code>Retry-After</code>. Ask for up to 100 colors in one call with <code>/v1/colors</code>."
  },
  {
    q: "Why OKLCH?",
    a: "Equal steps in OKLCH look equal to people. That makes it the right space for palettes, gradients and anything where you adjust lightness or chroma on purpose."
  },
  {
    q: "Can I run my own?",
    a: "It is one Hono app with no database. The self-hosting page covers the environment variables and a Vercel deploy."
  }
];

// src/web/home-sections.tsx
import { raw as raw2 } from "hono/html";

// src/generated/snippets/curl.ts
var curl = '<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#000000;font-weight:bold">curl</span><span style="color:#A3400A"> "https://your-host/v1/colors?count=100&#x26;format=oklch&#x26;hueMin=140&#x26;hueMax=170"</span></span></code></pre>';

// src/generated/snippets/js.ts
var js = `<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#0B5CAD;font-weight:bold">const</span><span style="color:#000000"> res </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#0B5CAD;font-weight:bold"> await</span><span style="color:#000000;font-weight:bold"> fetch</span><span style="color:#6B6B6B">(</span><span style="color:#A3400A">'https://your-host/v1/colors?count=100&#x26;format=oklch&#x26;hueMin=140&#x26;hueMax=170'</span><span style="color:#6B6B6B">);</span></span>
<span class="line"><span style="color:#0B5CAD;font-weight:bold">const</span><span style="color:#6B6B6B"> {</span><span style="color:#000000"> data </span><span style="color:#6B6B6B">}</span><span style="color:#6B6B6B;font-weight:bold"> =</span><span style="color:#0B5CAD;font-weight:bold"> await</span><span style="color:#000000"> res</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">json</span><span style="color:#6B6B6B">();</span></span>
<span class="line"></span>
<span class="line"><span style="color:#000000">console</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">log</span><span style="color:#6B6B6B">(</span><span style="color:#000000">data</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">map</span><span style="color:#6B6B6B">((</span><span style="color:#000000">color</span><span style="color:#6B6B6B">)</span><span style="color:#0B5CAD;font-weight:bold"> =></span><span style="color:#000000"> color</span><span style="color:#6B6B6B">.</span><span style="color:#000000">value</span><span style="color:#6B6B6B">));</span></span></code></pre>`;

// src/generated/snippets/python.ts
var python = '<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#0B5CAD;font-weight:bold">import</span><span style="color:#000000"> requests</span></span>\n<span class="line"></span>\n<span class="line"><span style="color:#000000">res </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#000000"> requests</span><span style="color:#6B6B6B">.</span><span style="color:#000000">get</span><span style="color:#6B6B6B">(</span><span style="color:#A3400A">"https://your-host/v1/colors?count=100&#x26;format=oklch&#x26;hueMin=140&#x26;hueMax=170"</span><span style="color:#6B6B6B">)</span></span>\n<span class="line"><span style="color:#000000">colors </span><span style="color:#6B6B6B;font-weight:bold">=</span><span style="color:#6B6B6B"> [</span><span style="color:#000000">c</span><span style="color:#6B6B6B">[</span><span style="color:#A3400A">"value"</span><span style="color:#6B6B6B">]</span><span style="color:#0B5CAD;font-weight:bold"> for</span><span style="color:#000000"> c </span><span style="color:#0B5CAD;font-weight:bold">in</span><span style="color:#000000"> res</span><span style="color:#6B6B6B">.</span><span style="color:#000000">json</span><span style="color:#6B6B6B">()[</span><span style="color:#A3400A">"data"</span><span style="color:#6B6B6B">]]</span></span></code></pre>';

// src/generated/snippets/go.ts
var go = '<pre class="shiki rcaas" style="background-color:#f4f4f4;color:#000000" tabindex="0"><code><span class="line"><span style="color:#000000">res</span><span style="color:#6B6B6B">,</span><span style="color:#000000"> err </span><span style="color:#6B6B6B;font-weight:bold">:=</span><span style="color:#000000"> http</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">Get</span><span style="color:#6B6B6B">(</span><span style="color:#A3400A">"https://your-host/v1/colors?count=100&#x26;format=oklch&#x26;hueMin=140&#x26;hueMax=170"</span><span style="color:#6B6B6B">)</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">if</span><span style="color:#000000"> err </span><span style="color:#6B6B6B;font-weight:bold">!=</span><span style="color:#0B5CAD;font-weight:bold"> nil</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#000000">	log</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">Fatal</span><span style="color:#6B6B6B">(</span><span style="color:#000000">err</span><span style="color:#6B6B6B">)</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">defer</span><span style="color:#000000"> res</span><span style="color:#6B6B6B">.</span><span style="color:#000000">Body</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">Close</span><span style="color:#6B6B6B">()</span></span>\n<span class="line"></span>\n<span class="line"><span style="color:#0B5CAD;font-weight:bold">var</span><span style="color:#000000"> body </span><span style="color:#0B5CAD;font-weight:bold">struct</span><span style="color:#6B6B6B"> {</span></span>\n<span class="line"><span style="color:#000000">	Data </span><span style="color:#6B6B6B">[]</span><span style="color:#0B5CAD;font-weight:bold">struct</span><span style="color:#6B6B6B">{</span><span style="color:#000000"> Value </span><span style="color:#0B5CAD;font-weight:bold">string</span><span style="color:#A3400A"> `json:"value"`</span><span style="color:#6B6B6B"> }</span><span style="color:#A3400A"> `json:"data"`</span></span>\n<span class="line"><span style="color:#6B6B6B">}</span></span>\n<span class="line"><span style="color:#000000">json</span><span style="color:#6B6B6B">.</span><span style="color:#000000;font-weight:bold">NewDecoder</span><span style="color:#6B6B6B">(</span><span style="color:#000000">res</span><span style="color:#6B6B6B">.</span><span style="color:#000000">Body</span><span style="color:#6B6B6B">).</span><span style="color:#000000;font-weight:bold">Decode</span><span style="color:#6B6B6B">(</span><span style="color:#6B6B6B;font-weight:bold">&#x26;</span><span style="color:#000000">body</span><span style="color:#6B6B6B">)</span></span></code></pre>';

// src/generated/snippets.ts
var SNIPPET_HTML = {
  curl,
  js,
  python,
  go
};

// src/web/snippets.ts
var QUERY = "count=100&format=oklch&hueMin=140&hueMax=170";
var HOME_SNIPPETS = [
  {
    id: "curl",
    label: "curl",
    lang: "bash",
    code: `curl "https://your-host/v1/colors?${QUERY}"`
  },
  {
    id: "js",
    label: "JavaScript",
    lang: "javascript",
    code: `const res = await fetch('https://your-host/v1/colors?${QUERY}');
const { data } = await res.json();

console.log(data.map((color) => color.value));`
  },
  {
    id: "python",
    label: "Python",
    lang: "python",
    code: `import requests

res = requests.get("https://your-host/v1/colors?${QUERY}")
colors = [c["value"] for c in res.json()["data"]]`
  },
  {
    id: "go",
    label: "Go",
    lang: "go",
    code: `res, err := http.Get("https://your-host/v1/colors?${QUERY}")
if err != nil {
	log.Fatal(err)
}
defer res.Body.Close()

var body struct {
	Data []struct{ Value string \`json:"value"\` } \`json:"data"\`
}
json.NewDecoder(res.Body).Decode(&body)`
  }
];
var HOME_REQUEST = `/v1/colors?${QUERY}&seed=mosaic`;

// src/web/home-sections.tsx
import { jsx as jsx3, jsxs as jsxs3 } from "hono/jsx/jsx-runtime";
function BentoSection(props) {
  const { data } = props;
  return /* @__PURE__ */ jsxs3("section", { class: "section", "aria-labelledby": "bento-title", children: [
    /* @__PURE__ */ jsxs3("div", { class: "section__head", children: [
      /* @__PURE__ */ jsx3("h2", { id: "bento-title", children: "One API for all your colors." }),
      /* @__PURE__ */ jsx3("p", { children: "Every tile below is a real response from the API, rendered from a fixed seed." })
    ] }),
    /* @__PURE__ */ jsxs3("div", { class: "bento", children: [
      /* @__PURE__ */ jsxs3("article", { class: "tile", children: [
        /* @__PURE__ */ jsxs3("div", { class: "tile__head", children: [
          /* @__PURE__ */ jsx3("h3", { children: "Random colors" }),
          /* @__PURE__ */ jsx3("p", { children: "One or a hundred, filtered by hue, lightness and chroma." }),
          /* @__PURE__ */ jsxs3("a", { class: "tile__link", href: "/docs/colors", children: [
            "Read the docs ",
            /* @__PURE__ */ jsx3(Icon, { name: "arrow_outward", size: 16 })
          ] })
        ] }),
        /* @__PURE__ */ jsxs3("div", { class: "tile__visual", children: [
          /* @__PURE__ */ jsx3("div", { class: "strip strip--tall", children: data.colors.map((hex) => /* @__PURE__ */ jsx3("i", { style: `--c:${hex}` })) }),
          /* @__PURE__ */ jsx3("div", { class: "hexes", children: data.colors.map((hex) => /* @__PURE__ */ jsx3("span", { children: hex })) })
        ] })
      ] }),
      /* @__PURE__ */ jsxs3("article", { class: "tile", children: [
        /* @__PURE__ */ jsxs3("div", { class: "tile__head", children: [
          /* @__PURE__ */ jsx3("h3", { children: "Palettes" }),
          /* @__PURE__ */ jsx3("p", { children: "Triadic, analogous, monochrome and more, from any starting color." }),
          /* @__PURE__ */ jsxs3("a", { class: "tile__link", href: "/docs/palettes", children: [
            "Read the docs ",
            /* @__PURE__ */ jsx3(Icon, { name: "arrow_outward", size: 16 })
          ] })
        ] }),
        /* @__PURE__ */ jsx3("div", { class: "tile__visual", children: data.palettes.map((p) => /* @__PURE__ */ jsxs3("div", { children: [
          /* @__PURE__ */ jsx3("div", { class: "strip", children: p.hexes.map((hex) => /* @__PURE__ */ jsx3("i", { style: `--c:${hex}` })) }),
          /* @__PURE__ */ jsx3("div", { class: "strip-label", style: "margin-top:4px", children: /* @__PURE__ */ jsx3("span", { children: p.type }) })
        ] })) })
      ] }),
      /* @__PURE__ */ jsxs3("article", { class: "tile", children: [
        /* @__PURE__ */ jsxs3("div", { class: "tile__head", children: [
          /* @__PURE__ */ jsx3("h3", { children: "Gradients" }),
          /* @__PURE__ */ jsx3("p", { children: "Linear, radial and conic, interpolated in OKLCH so midpoints stay bright." }),
          /* @__PURE__ */ jsxs3("a", { class: "tile__link", href: "/docs/gradients", children: [
            "Read the docs ",
            /* @__PURE__ */ jsx3(Icon, { name: "arrow_outward", size: 16 })
          ] })
        ] }),
        /* @__PURE__ */ jsx3("div", { class: "tile__visual", children: /* @__PURE__ */ jsx3("div", { class: "grads", children: data.gradients.map((g) => /* @__PURE__ */ jsx3("div", { class: "grad", style: `background:${g.fallback};background:${g.main}` })) }) })
      ] }),
      /* @__PURE__ */ jsxs3("article", { class: "tile", children: [
        /* @__PURE__ */ jsxs3("div", { class: "tile__head", children: [
          /* @__PURE__ */ jsx3("h3", { children: "Contrast" }),
          /* @__PURE__ */ jsx3("p", { children: "Accessible pairs on request, with WCAG ratios and APCA scores." }),
          /* @__PURE__ */ jsxs3("a", { class: "tile__link", href: "/docs/contrast", children: [
            "Read the docs ",
            /* @__PURE__ */ jsx3(Icon, { name: "arrow_outward", size: 16 })
          ] })
        ] }),
        /* @__PURE__ */ jsx3("div", { class: "tile__visual", children: /* @__PURE__ */ jsx3("div", { class: "pairs", children: data.pairs.map((p) => /* @__PURE__ */ jsxs3("div", { class: "pair", style: `--fg:${p.fg};--bg:${p.bg}`, children: [
          /* @__PURE__ */ jsx3("b", { children: "Aa" }),
          /* @__PURE__ */ jsxs3("small", { children: [
            /* @__PURE__ */ jsxs3("em", { children: [
              p.ratio,
              ":1"
            ] }),
            " ",
            p.level
          ] })
        ] })) }) })
      ] }),
      /* @__PURE__ */ jsxs3("article", { class: "tile", children: [
        /* @__PURE__ */ jsxs3("div", { class: "tile__head", children: [
          /* @__PURE__ */ jsx3("h3", { children: "Convert and name" }),
          /* @__PURE__ */ jsx3("p", { children: "Any format in, any format out, plus the nearest of 32,000 names." }),
          /* @__PURE__ */ jsxs3("a", { class: "tile__link", href: "/docs/convert", children: [
            "Read the docs ",
            /* @__PURE__ */ jsx3(Icon, { name: "arrow_outward", size: 16 })
          ] })
        ] }),
        /* @__PURE__ */ jsx3("div", { class: "tile__visual", children: /* @__PURE__ */ jsxs3("div", { class: "io", children: [
          /* @__PURE__ */ jsxs3("div", { class: "io__in", children: [
            /* @__PURE__ */ jsx3(Icon, { name: "swap_horiz", size: 18 }),
            data.convert.input
          ] }),
          /* @__PURE__ */ jsx3("div", { class: "io__out", children: data.convert.rows.map((r) => /* @__PURE__ */ jsxs3("div", { children: [
            r.label,
            " ",
            /* @__PURE__ */ jsx3("b", { children: r.value })
          ] })) })
        ] }) })
      ] }),
      /* @__PURE__ */ jsxs3("article", { class: "tile", children: [
        /* @__PURE__ */ jsxs3("div", { class: "tile__head", children: [
          /* @__PURE__ */ jsx3("h3", { children: "Seeds" }),
          /* @__PURE__ */ jsx3("p", { children: "The same seed gives the same color, on any machine, any day." }),
          /* @__PURE__ */ jsxs3("a", { class: "tile__link", href: "/docs/seeds-and-caching", children: [
            "Read the docs ",
            /* @__PURE__ */ jsx3(Icon, { name: "arrow_outward", size: 16 })
          ] })
        ] }),
        /* @__PURE__ */ jsxs3("div", { class: "tile__visual", children: [
          /* @__PURE__ */ jsxs3("span", { class: "seedline", children: [
            "seed=",
            data.seed.seed
          ] }),
          /* @__PURE__ */ jsx3("div", { class: "same", children: ["request 1", "request 2", "request 3"].map((label) => /* @__PURE__ */ jsxs3("div", { children: [
            /* @__PURE__ */ jsx3("i", { style: `--c:${data.seed.hex}` }),
            /* @__PURE__ */ jsx3("span", { children: label }),
            /* @__PURE__ */ jsx3("span", { children: data.seed.hex })
          ] })) })
        ] })
      ] })
    ] })
  ] });
}
function BuildSection(props) {
  const { data, publicUrl } = props;
  const host = publicUrl.replace(/\/$/, "");
  return /* @__PURE__ */ jsxs3("section", { class: "section", "aria-labelledby": "build-title", children: [
    /* @__PURE__ */ jsxs3("div", { class: "section__head", children: [
      /* @__PURE__ */ jsx3("h2", { id: "build-title", children: "From one request to a hundred colors." }),
      /* @__PURE__ */ jsx3("p", { children: "Ask for green-ish colors in OKLCH. This is the result, from the code on the left." })
    ] }),
    /* @__PURE__ */ jsxs3("div", { class: "build", children: [
      /* @__PURE__ */ jsxs3("div", { class: "build__code", children: [
        /* @__PURE__ */ jsx3("div", { class: "tabs", role: "tablist", "aria-label": "Language", children: HOME_SNIPPETS.map((s, i) => /* @__PURE__ */ jsx3(
          "button",
          {
            class: "tab",
            type: "button",
            role: "tab",
            id: `tab-${s.id}`,
            "aria-selected": i === 0 ? "true" : "false",
            "aria-controls": `panel-${s.id}`,
            tabindex: i === 0 ? 0 : -1,
            children: s.label
          }
        )) }),
        HOME_SNIPPETS.map((s, i) => /* @__PURE__ */ jsx3(
          "div",
          {
            class: "code",
            role: "tabpanel",
            id: `panel-${s.id}`,
            "aria-labelledby": `tab-${s.id}`,
            hidden: i !== 0,
            children: raw2((SNIPPET_HTML[s.id] ?? "").replaceAll("https://your-host", host))
          }
        ))
      ] }),
      /* @__PURE__ */ jsxs3("div", { class: "build__mosaic", children: [
        /* @__PURE__ */ jsx3(
          "div",
          {
            class: "mosaic",
            role: "img",
            "aria-label": "One hundred green colors returned by the request",
            children: data.mosaic.map((hex) => /* @__PURE__ */ jsx3("i", { style: `--c:${hex}` }))
          }
        ),
        /* @__PURE__ */ jsxs3("div", { class: "build__caption", children: [
          /* @__PURE__ */ jsxs3("span", { children: [
            data.mosaic.length,
            " colors"
          ] }),
          /* @__PURE__ */ jsx3("span", { children: HOME_REQUEST.split("&seed")[0] })
        ] })
      ] })
    ] })
  ] });
}

// src/web/home.tsx
import { jsx as jsx4, jsxs as jsxs4 } from "hono/jsx/jsx-runtime";
function HomePage(props) {
  const { data } = props;
  const hero = data.hero;
  return /* @__PURE__ */ jsx4(
    Layout,
    {
      title: "Random Color as a Service",
      description: "Random colors over HTTP in hex, RGB, HSL, OKLCH and nine other formats. Palettes, gradients, contrast pairs and color names. No API key.",
      path: "/",
      publicUrl: props.publicUrl,
      current: "home",
      scripts: ["home.js"],
      children: /* @__PURE__ */ jsxs4("div", { class: "container", children: [
        /* @__PURE__ */ jsxs4("section", { class: "hero", "aria-labelledby": "hero-title", children: [
          /* @__PURE__ */ jsxs4("a", { class: "pill", href: "/docs/errors-and-limits", "data-reveal": true, children: [
            /* @__PURE__ */ jsx4("span", { class: "dot" }),
            "Free, no API key"
          ] }),
          /* @__PURE__ */ jsxs4("h1", { id: "hero-title", children: [
            /* @__PURE__ */ jsx4("span", { class: "hero__line", children: /* @__PURE__ */ jsx4("span", { "data-line": true, children: "Random colors," }) }),
            /* @__PURE__ */ jsx4("span", { class: "hero__line", children: /* @__PURE__ */ jsx4("span", { "data-line": true, children: "served fresh." }) })
          ] }),
          /* @__PURE__ */ jsx4("p", { class: "lede", "data-reveal": true, children: "One GET request returns a color in hex, RGB, HSL, OKLCH or nine other formats. Palettes, gradients and contrast pairs are included." }),
          /* @__PURE__ */ jsxs4("div", { class: "cta-row", "data-reveal": true, children: [
            /* @__PURE__ */ jsx4("a", { class: "btn btn--ink", href: "/docs/quickstart", children: "Read the docs" }),
            /* @__PURE__ */ jsx4("a", { class: "btn btn--soft", href: "/reference#get-v1-color", children: "Open API reference" })
          ] })
        ] }),
        /* @__PURE__ */ jsxs4(
          "section",
          {
            class: "demo",
            id: "demo",
            "data-reveal": true,
            "aria-label": "Live demo",
            "data-endpoint": "/v1/color",
            children: [
              /* @__PURE__ */ jsxs4(
                "div",
                {
                  class: "demo__swatch",
                  id: "demo-swatch",
                  "data-tone": hero.tone,
                  style: `--swatch:${hero.hex};--swatch-ink:${hero.tone === "light" ? "#000" : "#fff"}`,
                  children: [
                    /* @__PURE__ */ jsx4("div", { class: "demo__value", id: "demo-value", "aria-live": "polite", children: hero.value }),
                    /* @__PURE__ */ jsxs4("div", { class: "demo__label", children: [
                      /* @__PURE__ */ jsx4("div", { class: "demo__name", id: "demo-name", children: hero.name }),
                      /* @__PURE__ */ jsx4("div", { class: "demo__hex", id: "demo-hex", children: hero.hex })
                    ] })
                  ]
                }
              ),
              /* @__PURE__ */ jsxs4("div", { class: "demo__panel", children: [
                /* @__PURE__ */ jsx4(
                  "fieldset",
                  {
                    class: "chips",
                    style: "border:0;padding:2px;margin:-2px;min-width:0",
                    "aria-label": "Output format",
                    children: DEMO_FORMATS.map((f) => /* @__PURE__ */ jsxs4("label", { class: "chip", children: [
                      /* @__PURE__ */ jsx4("input", { type: "radio", name: "format", value: f, checked: f === "oklch" }),
                      /* @__PURE__ */ jsx4("span", { children: f })
                    ] }))
                  }
                ),
                /* @__PURE__ */ jsxs4("div", { class: "demo__req", children: [
                  /* @__PURE__ */ jsx4("span", { class: "method", children: "GET" }),
                  /* @__PURE__ */ jsxs4("code", { id: "demo-url", children: [
                    "/v1/color?format=",
                    /* @__PURE__ */ jsx4("b", { children: "oklch" })
                  ] })
                ] }),
                /* @__PURE__ */ jsx4("div", { class: "copyable", children: /* @__PURE__ */ jsx4("pre", { class: "demo__json", id: "demo-json", tabindex: 0, children: /* @__PURE__ */ jsx4("code", { children: raw3(jsonToHtml(hero.json)) }) }) }),
                /* @__PURE__ */ jsxs4("div", { class: "demo__foot", children: [
                  /* @__PURE__ */ jsxs4("div", { class: "demo__meta", children: [
                    /* @__PURE__ */ jsx4("span", { class: "status status--ok", id: "demo-status", children: "200" }),
                    /* @__PURE__ */ jsx4("span", { id: "demo-ms", children: "live" })
                  ] }),
                  /* @__PURE__ */ jsxs4("button", { class: "btn btn--ink", type: "button", id: "demo-roll", children: [
                    /* @__PURE__ */ jsx4(Icon, { name: "casino", size: 22 }),
                    "Roll another",
                    /* @__PURE__ */ jsx4("kbd", { children: "R" })
                  ] })
                ] })
              ] })
            ]
          }
        ),
        /* @__PURE__ */ jsxs4("section", { class: "section", "aria-labelledby": "formats-title", children: [
          /* @__PURE__ */ jsxs4("div", { class: "section__head", children: [
            /* @__PURE__ */ jsx4("h2", { id: "formats-title", children: "Thirteen formats, one parameter." }),
            /* @__PURE__ */ jsx4("p", { children: "Ask for oklch, get oklch. Send hex, rgb, a CSS keyword or any of 32,000 color names, and it still understands you." })
          ] }),
          /* @__PURE__ */ jsx4("dl", { class: "formats", style: "margin:0", children: data.formats.map((f) => /* @__PURE__ */ jsxs4(
            "div",
            {
              class: f.format === "oklch" || f.format === "name" ? "format format--wide" : "format",
              children: [
                /* @__PURE__ */ jsx4("dt", { children: f.format }),
                /* @__PURE__ */ jsx4("dd", { children: f.value })
              ]
            }
          )) })
        ] }),
        /* @__PURE__ */ jsx4(BentoSection, { data }),
        /* @__PURE__ */ jsx4(BuildSection, { data, publicUrl: props.publicUrl }),
        /* @__PURE__ */ jsxs4("section", { class: "section", "aria-labelledby": "less-title", children: [
          /* @__PURE__ */ jsx4("div", { class: "section__head", children: /* @__PURE__ */ jsx4("h2", { id: "less-title", children: "Less setup. More colors." }) }),
          /* @__PURE__ */ jsxs4("div", { class: "features", children: [
            /* @__PURE__ */ jsxs4("div", { class: "feature", children: [
              /* @__PURE__ */ jsx4("span", { class: "feature__icon", children: /* @__PURE__ */ jsx4(Icon, { name: "key_off", size: 26 }) }),
              /* @__PURE__ */ jsx4("h3", { children: "No keys, no signup" }),
              /* @__PURE__ */ jsx4("p", { children: "Send a GET request. That is the whole onboarding." })
            ] }),
            /* @__PURE__ */ jsxs4("div", { class: "feature", children: [
              /* @__PURE__ */ jsx4("span", { class: "feature__icon", children: /* @__PURE__ */ jsx4(Icon, { name: "casino", size: 26 }) }),
              /* @__PURE__ */ jsx4("h3", { children: "Repeatable on demand" }),
              /* @__PURE__ */ jsx4("p", { children: "Every response includes its seed. Send it back to get the same colors again." })
            ] }),
            /* @__PURE__ */ jsxs4("div", { class: "feature", children: [
              /* @__PURE__ */ jsx4("span", { class: "feature__icon", children: /* @__PURE__ */ jsx4(Icon, { name: "speed", size: 26 }) }),
              /* @__PURE__ */ jsx4("h3", { children: "Easy on your cache" }),
              /* @__PURE__ */ jsx4("p", { children: "Seeded and conversion responses are cacheable, so a CDN can do most of the work." })
            ] })
          ] })
        ] }),
        /* @__PURE__ */ jsxs4("section", { class: "section", "aria-labelledby": "faq-title", children: [
          /* @__PURE__ */ jsx4("div", { class: "section__head", children: /* @__PURE__ */ jsx4("h2", { id: "faq-title", children: "Frequently asked questions." }) }),
          /* @__PURE__ */ jsx4("div", { class: "faq", children: FAQ.map((item) => /* @__PURE__ */ jsxs4("details", { children: [
            /* @__PURE__ */ jsxs4("summary", { children: [
              item.q,
              /* @__PURE__ */ jsx4(Icon, { name: "keyboard_arrow_down", size: 24 })
            ] }),
            /* @__PURE__ */ jsx4("div", { class: "faq__a", children: /* @__PURE__ */ jsx4("div", { children: raw3(item.a) }) })
          ] })) })
        ] }),
        /* @__PURE__ */ jsxs4("section", { class: "closer", "aria-labelledby": "closer-title", children: [
          /* @__PURE__ */ jsx4("h2", { id: "closer-title", children: "Make something colorful." }),
          /* @__PURE__ */ jsx4("p", { children: "Your next gradient, avatar fallback or chart palette is one request away." }),
          /* @__PURE__ */ jsxs4("div", { class: "cta-row", children: [
            /* @__PURE__ */ jsx4("a", { class: "btn btn--paper", href: "/docs/quickstart", children: "Read the docs" }),
            /* @__PURE__ */ jsx4("a", { class: "btn btn--outline", href: "/reference#get-v1-color", children: "Open API reference" })
          ] })
        ] })
      ] })
    }
  );
}
function NotFoundPage(props) {
  return /* @__PURE__ */ jsx4(
    Layout,
    {
      title: "Page not found",
      description: "This page does not exist.",
      path: "/404",
      publicUrl: props.publicUrl,
      noindex: true,
      children: /* @__PURE__ */ jsxs4("div", { class: "container lost", children: [
        /* @__PURE__ */ jsx4("h1", { children: "No such page." }),
        /* @__PURE__ */ jsx4("p", { children: "Whatever color you were looking for, it is not here. The docs and the API reference are." }),
        /* @__PURE__ */ jsxs4("div", { class: "cta-row", children: [
          /* @__PURE__ */ jsx4("a", { class: "btn btn--ink", href: "/", children: "Back home" }),
          /* @__PURE__ */ jsx4("a", { class: "btn btn--soft", href: "/docs/quickstart", children: "Read the docs" })
        ] })
      ] })
    }
  );
}

// src/web/reference.tsx
import { raw as raw4 } from "hono/html";
import { jsx as jsx5, jsxs as jsxs5 } from "hono/jsx/jsx-runtime";
var EXAMPLE_URLS = {
  "/v1/color": "/v1/color?format=oklch&seed=hello",
  "/v1/colors": "/v1/colors?count=3&format=hex&seed=hello",
  "/v1/palette": "/v1/palette?type=triadic&base=%23ff8800&format=hex",
  "/v1/gradient": "/v1/gradient?type=linear&stops=3&seed=sunrise",
  "/v1/contrast": "/v1/contrast?fg=%23141414&bg=white",
  "/v1/convert": "/v1/convert?color=darkorange&format=oklch",
  "/v1/names": "/v1/names?color=%23ff8800&limit=3"
};
function ParamField(props) {
  const { param } = props;
  const id = `${props.op.id}--${param.name}`;
  const placeholder = param.defaultValue !== void 0 ? `default: ${param.defaultValue}` : param.example ?? "";
  return /* @__PURE__ */ jsxs5("div", { class: "param", children: [
    /* @__PURE__ */ jsxs5("label", { class: "param__label", for: id, children: [
      /* @__PURE__ */ jsx5("span", { class: "param__name", children: param.name }),
      /* @__PURE__ */ jsx5("span", { class: "param__type", children: param.typeLabel }),
      param.required ? /* @__PURE__ */ jsx5("span", { class: "param__req", children: "required" }) : null
    ] }),
    param.kind === "enum" ? /* @__PURE__ */ jsxs5("select", { class: "field", id, name: param.name, children: [
      /* @__PURE__ */ jsx5("option", { value: "", children: param.defaultValue !== void 0 ? `default (${param.defaultValue})` : "not set" }),
      param.options.map((o) => /* @__PURE__ */ jsx5("option", { value: o, selected: param.required && o === param.example, children: o }))
    ] }) : /* @__PURE__ */ jsx5(
      "input",
      {
        class: "field",
        id,
        name: param.name,
        type: param.kind === "number" ? "number" : "text",
        step: param.kind === "number" ? "any" : void 0,
        min: param.min,
        max: param.max,
        placeholder,
        required: param.required,
        autocomplete: "off",
        spellcheck: false,
        value: param.required ? param.example : void 0
      }
    ),
    param.description ? /* @__PURE__ */ jsx5("p", { class: "param__help", children: raw4(inlineCode(param.description)) }) : null
  ] });
}
var escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
var inlineCode = (s) => escape(s).replace(/`([^`]+)`/g, "<code>$1</code>");
function Operation(props) {
  const { op } = props;
  const basic = op.params.filter((p) => !p.advanced);
  const advanced = op.params.filter((p) => p.advanced);
  const exampleUrl = EXAMPLE_URLS[op.path] ?? op.path;
  return /* @__PURE__ */ jsxs5("section", { class: "op", id: op.id, "data-path": op.path, "data-example": exampleUrl, children: [
    /* @__PURE__ */ jsxs5("header", { class: "op__head", children: [
      /* @__PURE__ */ jsxs5("div", { class: "op__route", children: [
        /* @__PURE__ */ jsx5("span", { class: "method", children: "GET" }),
        /* @__PURE__ */ jsx5("span", { children: op.path })
      ] }),
      /* @__PURE__ */ jsx5("h2", { children: op.summary }),
      /* @__PURE__ */ jsx5("p", { children: raw4(inlineCode(op.description)) })
    ] }),
    /* @__PURE__ */ jsxs5("div", { class: "op__body", children: [
      /* @__PURE__ */ jsxs5("form", { class: "panel", novalidate: true, "data-form": true, children: [
        /* @__PURE__ */ jsx5("div", { class: "panel__title", children: "Parameters" }),
        basic.length === 0 && advanced.length === 0 ? /* @__PURE__ */ jsx5("p", { class: "param__help", children: "No parameters." }) : null,
        /* @__PURE__ */ jsx5("div", { class: "params", children: basic.map((param) => /* @__PURE__ */ jsx5(ParamField, { op, param })) }),
        advanced.length > 0 ? /* @__PURE__ */ jsxs5("details", { class: "params-more", children: [
          /* @__PURE__ */ jsxs5("summary", { children: [
            "Filters",
            /* @__PURE__ */ jsx5(Icon, { name: "keyboard_arrow_down", size: 20 })
          ] }),
          /* @__PURE__ */ jsx5("div", { class: "params", children: advanced.map((param) => /* @__PURE__ */ jsx5(ParamField, { op, param })) })
        ] }) : null,
        /* @__PURE__ */ jsxs5("div", { class: "params__actions", children: [
          /* @__PURE__ */ jsxs5("button", { class: "btn btn--ink btn--sm", type: "submit", children: [
            /* @__PURE__ */ jsx5(Icon, { name: "play_arrow", size: 20 }),
            /* @__PURE__ */ jsx5("span", { children: "Send request" })
          ] }),
          /* @__PURE__ */ jsx5("button", { class: "btn btn--soft btn--sm", type: "reset", children: "Reset" })
        ] })
      ] }),
      /* @__PURE__ */ jsxs5("div", { class: "op__right", children: [
        /* @__PURE__ */ jsxs5("div", { class: "panel", children: [
          /* @__PURE__ */ jsx5("div", { class: "panel__title", children: "Request" }),
          /* @__PURE__ */ jsxs5("div", { class: "reqline", children: [
            /* @__PURE__ */ jsx5("span", { class: "method", children: "GET" }),
            /* @__PURE__ */ jsx5("code", { "data-url": true, children: exampleUrl })
          ] }),
          /* @__PURE__ */ jsx5("div", { class: "tabs", role: "tablist", "aria-label": "Language", children: ["curl", "JavaScript", "Python", "Go"].map((label, i) => /* @__PURE__ */ jsx5(
            "button",
            {
              class: "tab",
              type: "button",
              role: "tab",
              "data-lang": label,
              "aria-selected": i === 0 ? "true" : "false",
              tabindex: i === 0 ? 0 : -1,
              children: label
            }
          )) }),
          /* @__PURE__ */ jsx5("div", { class: "snippet", children: /* @__PURE__ */ jsx5("pre", { children: /* @__PURE__ */ jsx5("code", { "data-snippet": true }) }) })
        ] }),
        /* @__PURE__ */ jsxs5("div", { class: "panel result", "data-result": true, "aria-live": "polite", children: [
          /* @__PURE__ */ jsx5("div", { class: "panel__title", children: "Response" }),
          /* @__PURE__ */ jsxs5("div", { class: "result__meta", "data-meta": true, children: [
            /* @__PURE__ */ jsx5("span", { class: "status status--ok", children: "200" }),
            /* @__PURE__ */ jsxs5("span", { class: "result__tag", "data-note": true, children: [
              "example: ",
              exampleUrl
            ] })
          ] }),
          /* @__PURE__ */ jsx5("div", { class: "result__swatches", "data-swatches": true }),
          /* @__PURE__ */ jsx5("div", { class: "copyable", children: /* @__PURE__ */ jsx5("pre", { class: "result__body", tabindex: 0, children: /* @__PURE__ */ jsx5("code", { "data-body": true, children: raw4(jsonToHtml(props.example)) }) }) }),
          /* @__PURE__ */ jsxs5("details", { class: "result__headers", hidden: true, "data-headers-wrap": true, children: [
            /* @__PURE__ */ jsx5("summary", { children: "Response headers" }),
            /* @__PURE__ */ jsx5("pre", { children: /* @__PURE__ */ jsx5("code", { "data-headers": true }) })
          ] })
        ] })
      ] })
    ] })
  ] });
}
function ReferencePage(props) {
  const tags = [...new Set(props.operations.map((o) => o.tag))];
  const base = props.publicUrl.replace(/\/$/, "");
  return /* @__PURE__ */ jsx5(
    Layout,
    {
      title: "API reference",
      description: "Every endpoint, every parameter, with a live request panel. Send real requests from the page.",
      path: "/reference",
      publicUrl: props.publicUrl,
      current: "reference",
      scripts: ["reference.js"],
      children: /* @__PURE__ */ jsxs5("div", { class: "container", children: [
        /* @__PURE__ */ jsxs5("div", { class: "ref__intro", children: [
          /* @__PURE__ */ jsx5("h1", { children: "API reference" }),
          /* @__PURE__ */ jsx5("p", { children: "Fill in the parameters, send a real request and see the response with its headers. This page is generated from the same OpenAPI document the API publishes." }),
          /* @__PURE__ */ jsxs5("div", { class: "ref__base", children: [
            /* @__PURE__ */ jsxs5("span", { class: "base-url", children: [
              /* @__PURE__ */ jsx5("code", { id: "base-url", children: base }),
              /* @__PURE__ */ jsxs5("button", { class: "copy", type: "button", "data-copy-text": base, "aria-label": "Copy base URL", children: [
                /* @__PURE__ */ jsx5(Icon, { name: "content_copy", size: 16 }),
                "Copy"
              ] })
            ] }),
            /* @__PURE__ */ jsxs5("a", { class: "btn btn--soft btn--sm", href: "/openapi.json", children: [
              /* @__PURE__ */ jsx5(Icon, { name: "data_object", size: 18 }),
              "OpenAPI JSON"
            ] })
          ] })
        ] }),
        /* @__PURE__ */ jsxs5("div", { class: "ref", children: [
          /* @__PURE__ */ jsx5("aside", { class: "ref__side", "aria-label": "Endpoints", children: /* @__PURE__ */ jsxs5("details", { class: "docs__menu", children: [
            /* @__PURE__ */ jsxs5("summary", { children: [
              "Endpoints",
              /* @__PURE__ */ jsx5(Icon, { name: "keyboard_arrow_down", size: 22 })
            ] }),
            /* @__PURE__ */ jsx5("div", { children: tags.map((tag) => /* @__PURE__ */ jsxs5("div", { class: "nav-group", children: [
              /* @__PURE__ */ jsx5("h2", { children: tag }),
              props.operations.filter((o) => o.tag === tag).map((o) => /* @__PURE__ */ jsxs5("a", { class: "nav-item", href: `#${o.id}`, "data-spy": o.id, children: [
                /* @__PURE__ */ jsx5("span", { class: "method", children: "GET" }),
                /* @__PURE__ */ jsx5("span", { children: o.path })
              ] }))
            ] })) })
          ] }) }),
          /* @__PURE__ */ jsx5("div", { class: "ref__main", children: props.operations.map((op) => /* @__PURE__ */ jsx5(Operation, { op, example: props.examples[op.path] })) })
        ] })
      ] })
    }
  );
}

// src/web/showcase.ts
async function call(url, parse2) {
  const { status, json } = await exampleResponse(url);
  if (status !== 200) throw new Error(`showcase request ${url} returned ${status}`);
  return parse2(json);
}
function toneFor(hex) {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  const c = { r: n >> 16 & 255, g: n >> 8 & 255, b: n & 255, a: 1 };
  const white = wcagRatio(c, { r: 255, g: 255, b: 255, a: 1 });
  const black = wcagRatio(c, { r: 0, g: 0, b: 0, a: 1 });
  return black >= white ? "light" : "dark";
}
async function build() {
  const heroUrl = "/v1/color?format=oklch&seed=hello";
  const heroRes = await exampleResponse(heroUrl);
  const hero = ColorResponse.parse(heroRes.json).data;
  const [colors2, triadic, analogous, mono, g1, g2, g3, pairA, pairB, convert2, seedColor, mosaic] = await Promise.all([
    call("/v1/colors?count=5&seed=bento-colors", (j) => ColorsResponse.parse(j)),
    call("/v1/palette?type=triadic&base=%23ff8800", (j) => PaletteResponse.parse(j)),
    call(
      "/v1/palette?type=analogous&count=5&base=%2300aa55&seed=a",
      (j) => PaletteResponse.parse(j)
    ),
    call("/v1/palette?type=monochrome&count=6&base=%237a5cff", (j) => PaletteResponse.parse(j)),
    call("/v1/gradient?type=linear&stops=3&angle=120&seed=g1", (j) => GradientResponse.parse(j)),
    call("/v1/gradient?type=radial&stops=3&seed=g2", (j) => GradientResponse.parse(j)),
    call("/v1/gradient?type=linear&stops=3&angle=300&seed=g3", (j) => GradientResponse.parse(j)),
    call("/v1/contrast?level=AA&seed=pair-a", (j) => ContrastResponse.parse(j)),
    call("/v1/contrast?level=AAA&seed=pair-b", (j) => ContrastResponse.parse(j)),
    call("/v1/convert?color=darkorange&format=all", (j) => ConvertResponse.parse(j)),
    call("/v1/color?seed=launch", (j) => ColorResponse.parse(j)),
    call(HOME_REQUEST, (j) => ColorsResponse.parse(j))
  ]);
  const formats2 = FORMATS.map((format2) => ({
    format: format2,
    value: convert2.data.formats?.[format2] ?? ""
  }));
  const pair = (r, level) => ({
    fg: r.data.foreground.hex,
    bg: r.data.background.hex,
    ratio: r.data.wcag.ratio,
    level
  });
  const grad = (r) => ({
    main: r.data.css,
    fallback: r.data.cssFallback
  });
  const f = convert2.data.formats;
  return {
    hero: {
      url: heroUrl,
      json: heroRes.json,
      hex: hero.hex,
      name: hero.name.name,
      value: hero.value,
      tone: toneFor(hero.hex)
    },
    formats: formats2,
    colors: colors2.data.map((c) => c.hex),
    palettes: [
      { type: "triadic", hexes: triadic.data.colors.map((c) => c.hex) },
      { type: "analogous", hexes: analogous.data.colors.map((c) => c.hex) },
      { type: "monochrome", hexes: mono.data.colors.map((c) => c.hex) }
    ],
    gradients: [grad(g1), grad(g2), grad(g3)],
    pairs: [pair(pairA, "AA"), pair(pairB, "AAA")],
    convert: {
      input: "darkorange",
      rows: [
        { label: "hex", value: f?.hex ?? "" },
        { label: "rgb", value: f?.rgb ?? "" },
        { label: "hsl", value: f?.hsl ?? "" },
        { label: "oklch", value: f?.oklch ?? "" },
        { label: "name", value: f?.name ?? "" }
      ]
    },
    seed: { seed: "launch", hex: seedColor.data.hex },
    mosaic: mosaic.data.map((c) => c.hex)
  };
}
var cached3;
function getShowcase() {
  cached3 ??= build().catch((error) => {
    cached3 = void 0;
    throw error;
  });
  return cached3;
}

// src/web/spec.ts
import { z as z5 } from "zod";
var ParamSchema = z5.object({
  name: z5.string(),
  in: z5.string(),
  required: z5.boolean().optional(),
  description: z5.string().optional(),
  example: z5.unknown().optional(),
  schema: z5.looseObject({
    type: z5.union([z5.string(), z5.array(z5.string())]).optional(),
    enum: z5.array(z5.unknown()).optional(),
    default: z5.unknown().optional(),
    minimum: z5.number().optional(),
    maximum: z5.number().optional(),
    anyOf: z5.array(z5.unknown()).optional()
  }).optional()
});
var OperationSchema = z5.object({
  summary: z5.string(),
  description: z5.string().optional(),
  tags: z5.array(z5.string()).default([]),
  parameters: z5.array(ParamSchema).default([])
});
var DocSchema = z5.object({
  paths: z5.record(z5.string(), z5.object({ get: OperationSchema.optional() }))
});
var primaryType = (t) => Array.isArray(t) ? t.find((x) => x !== "null") : t;
var stringify = (v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : void 0;
function readOperations(doc) {
  const parsed = DocSchema.parse(doc);
  return Object.entries(parsed.paths).flatMap(([path, item]) => {
    const op = item.get;
    if (!op) return [];
    const params = op.parameters.filter((p) => p.in === "query").map((p) => {
      const schema2 = p.schema ?? {};
      const options = (schema2.enum ?? []).flatMap((o) => stringify(o) ?? []);
      const type = primaryType(schema2.type);
      const isNumber = type === "number" || type === "integer";
      const kind = options.length > 0 ? "enum" : isNumber ? "number" : "text";
      return {
        name: p.name,
        kind,
        typeLabel: kind === "enum" ? "enum" : isNumber ? type : schema2.anyOf ? "number | random" : "string",
        required: p.required ?? false,
        description: p.description ?? "",
        options,
        defaultValue: stringify(schema2.default),
        min: schema2.minimum,
        max: schema2.maximum,
        example: stringify(p.example ?? schema2["example"]),
        advanced: /^(hue|lightness|chroma)(Min|Max)$/.test(p.name)
      };
    });
    return [
      {
        id: `get${path.replaceAll("/", "-")}`,
        path,
        tag: op.tags[0] ?? "Other",
        summary: op.summary,
        description: op.description ?? "",
        params
      }
    ];
  });
}

// src/web/pages.tsx
var PAGE_CACHE = "public, max-age=0, s-maxage=300, stale-while-revalidate=86400";
async function html11(c, node, status = 200) {
  await warmStars();
  const body = await node.toString();
  c.header("Cache-Control", status === 200 ? PAGE_CACHE : "no-store");
  return c.html(`<!doctype html>${body}`, status);
}
function registerPages(app2, spec) {
  const publicUrl = getEnv().PUBLIC_URL;
  const operations = readOperations(spec);
  let examples;
  const loadExamples = () => {
    examples ??= Promise.all(
      operations.map(async (op) => {
        const { json } = await exampleResponse(EXAMPLE_URLS[op.path] ?? op.path);
        return [op.path, json];
      })
    ).then((pairs) => Object.fromEntries(pairs));
    return examples;
  };
  app2.get("/", async (c) => html11(c, HomePage({ data: await getShowcase(), publicUrl })));
  app2.get("/docs", (c) => c.redirect("/docs/quickstart", 302));
  const base = publicUrl.replace(/\/$/, "");
  const withHost = (text2) => text2.replaceAll("https://your-host", base);
  const text = (c, body, type) => {
    c.header("Cache-Control", PAGE_CACHE);
    c.header("Content-Type", `${type}; charset=utf-8`);
    return c.body(body);
  };
  const llmsTxt = [
    "# Random Color as a Service",
    "",
    "> Random colors over HTTP. GET requests, JSON responses, no key, no signup. Every response includes the seed that produced it, so any result can be replayed.",
    "",
    `Base URL: ${base}`,
    `OpenAPI 3.1: ${base}/openapi.json`,
    "",
    "## Endpoints",
    ...operations.map((o) => `- \`GET ${o.path}\`: ${o.summary}`),
    "",
    "## Docs",
    ...DOCS.map((p) => `- [${p.title}](${base}/docs/${p.slug}.md): ${p.description}`),
    "",
    "## Optional",
    `- [Everything in one file](${base}/llms-full.txt)`,
    `- [API reference](${base}/reference)`,
    ""
  ].join("\n");
  const llmsFullTxt = withHost(DOCS.map((p) => p.markdown).join("\n---\n\n"));
  const robotsTxt = `User-agent: *
Allow: /

Sitemap: ${base}/sitemap.xml
`;
  const sitemapXml = (() => {
    const paths = ["/", "/reference", ...DOCS.map((p) => `/docs/${p.slug}`)];
    const urls = paths.map((p) => `  <url><loc>${base}${p}</loc></url>`).join("\n");
    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
  })();
  app2.get("/docs/:slug", (c) => {
    const param = c.req.param("slug");
    const wantsMarkdown = param.endsWith(".md") || c.req.header("accept")?.includes("text/markdown");
    const slug = param.replace(/\.md$/, "");
    const page = DOCS.find((p) => p.slug === slug);
    if (!page) return html11(c, NotFoundPage({ publicUrl }), 404);
    if (wantsMarkdown) {
      c.header("Vary", "Accept");
      return text(c, withHost(page.markdown), "text/markdown");
    }
    c.header("Vary", "Accept");
    return html11(c, DocsPageView({ page, pages: DOCS, publicUrl }));
  });
  app2.get("/llms.txt", (c) => text(c, llmsTxt, "text/plain"));
  app2.get("/llms-full.txt", (c) => text(c, llmsFullTxt, "text/plain"));
  app2.get("/robots.txt", (c) => text(c, robotsTxt, "text/plain"));
  app2.get("/sitemap.xml", (c) => text(c, sitemapXml, "application/xml"));
  app2.get(
    "/reference",
    async (c) => html11(c, ReferencePage({ operations, examples: await loadExamples(), publicUrl }))
  );
}
async function notFoundPage() {
  await warmStars();
  const node = NotFoundPage({ publicUrl: getEnv().PUBLIC_URL });
  return `<!doctype html>${await node.toString()}`;
}

// src/app.ts
function createApp(deps = {}) {
  const env = getEnv();
  initSentry(env);
  const app2 = new OpenAPIHono3();
  app2.use(compress());
  app2.use("*", requestContext);
  app2.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        styleSrcAttr: ["'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"]
      },
      referrerPolicy: "strict-origin-when-cross-origin",
      permissionsPolicy: { camera: [], microphone: [], geolocation: [], payment: [] },
      strictTransportSecurity: "max-age=63072000; includeSubDomains"
    })
  );
  app2.use(
    "/v1/*",
    cors({
      origin: "*",
      allowMethods: ["GET", "OPTIONS"],
      exposeHeaders: [
        "RateLimit-Limit",
        "RateLimit-Remaining",
        "RateLimit-Reset",
        "Retry-After",
        "X-Request-Id"
      ],
      maxAge: 86400
    })
  );
  app2.use("/openapi.json", cors({ origin: "*", allowMethods: ["GET", "OPTIONS"] }));
  app2.use(
    "/v1/*",
    rateLimit(deps.limiter ?? createLimiter(env), deps.trustProxy ?? env.TRUST_PROXY)
  );
  app2.get("/health", (c) => c.json({ status: "ok" }));
  app2.route("/", api);
  const docConfig = {
    openapi: "3.1.0",
    info: {
      title: "Random Color as a Service",
      version: "1.0.0",
      description: "Random colors in every format, over HTTP. Palettes, gradients, contrast pairs, conversion and color names. No keys. Rate limited per IP."
    },
    servers: [{ url: env.PUBLIC_URL }],
    tags: [
      { name: "Colors", description: "Random colors" },
      { name: "Palettes", description: "Harmonies and random palettes" },
      { name: "Gradients", description: "Random gradients as CSS" },
      { name: "Accessibility", description: "Contrast pairs and checks" },
      { name: "Conversion", description: "Convert and name colors" }
    ]
  };
  app2.doc31("/openapi.json", docConfig);
  registerPages(app2, app2.getOpenAPI31Document(docConfig));
  app2.notFound(async (c) => {
    const path = c.req.path;
    if (path.startsWith("/v1/") || path === "/openapi.json") {
      return c.json(
        errorBody("not_found", "No such endpoint. Try /v1/color.", c.get("requestId")),
        404
      );
    }
    return c.html(await notFoundPage(), 404);
  });
  app2.onError((error, c) => {
    const requestId = c.get("requestId");
    if (error instanceof AppError) {
      return c.json(errorBody(error.code, error.message, requestId, error.details), error.status);
    }
    c.get("log").error({ err: error }, "unhandled error");
    captureError(error, { requestId, method: c.req.method, path: c.req.path });
    return c.json(
      errorBody(
        "internal_error",
        "Something broke on our side. Try again, and quote the request id if it persists.",
        requestId
      ),
      500
    );
  });
  return app2;
}

// src/vercel.ts
var app = createApp();
var GET = handle(app);
var OPTIONS = handle(app);
var HEAD = handle(app);
export {
  GET,
  HEAD,
  OPTIONS
};
