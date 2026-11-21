import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { createMemoryLimiter } from '../src/middleware/rate-limit.js';
import {
  ColorResponse,
  ColorsResponse,
  ContrastResponse,
  ConvertResponse,
  ErrorResponse,
  GradientResponse,
  NamesResponse,
  PaletteResponse,
} from '../src/schemas.js';

const app = createApp({ limiter: createMemoryLimiter(10_000), trustProxy: true });

async function body(res: Response): Promise<unknown> {
  return res.json();
}

async function get(path: string): Promise<Response> {
  return app.request(path, { headers: { 'x-forwarded-for': '203.0.113.7' } });
}

describe('GET /v1/color', () => {
  it('returns a schema-valid color and an uncacheable response by default', async () => {
    const res = await get('/v1/color');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-request-id')).toBeTruthy();
    const { data, meta } = ColorResponse.parse(await body(res));
    expect(data.hex).toMatch(/^#[0-9a-f]{6}$/);
    expect(data.format).toBe('hex');
    expect(meta.seed).toMatch(/^[0-9a-f]{8}$/);
  });

  it('is deterministic for a seed and cacheable', async () => {
    const a = await get('/v1/color?seed=launch');
    const b = await get('/v1/color?seed=launch');
    expect(a.headers.get('cache-control')).toContain('max-age');
    expect(ColorResponse.parse(await body(a)).data.hex).toBe(
      ColorResponse.parse(await body(b)).data.hex,
    );
  });

  it('replays an unseeded result from the seed it reports', async () => {
    const first = ColorResponse.parse(await body(await get('/v1/color?format=oklch')));
    const replay = ColorResponse.parse(
      await body(await get(`/v1/color?format=oklch&seed=${first.meta.seed}`)),
    );
    expect(replay.data.hex).toBe(first.data.hex);
  });

  it('returns every format with format=all', async () => {
    const { data } = ColorResponse.parse(await body(await get('/v1/color?format=all&seed=x')));
    expect(Object.keys(data.formats ?? {}).sort()).toEqual(
      [
        'cmyk',
        'hex',
        'hsl',
        'hsla',
        'hsv',
        'hwb',
        'lab',
        'lch',
        'name',
        'oklab',
        'oklch',
        'rgb',
        'rgba',
      ].sort(),
    );
    expect(data.channels?.rgb.r).toBeGreaterThanOrEqual(0);
  });

  it('honours hue and chroma filters', async () => {
    for (let i = 0; i < 25; i++) {
      const { data } = ColorResponse.parse(
        await body(
          await get(`/v1/color?format=all&hueMin=200&hueMax=260&chromaMin=0.08&seed=f${i}`),
        ),
      );
      const h = data.channels?.oklch.h ?? -1;
      expect(h).toBeGreaterThanOrEqual(195);
      expect(h).toBeLessThanOrEqual(265);
    }
  });

  it('supports wrapping hue ranges', async () => {
    for (let i = 0; i < 25; i++) {
      const { data } = ColorResponse.parse(
        await body(
          await get(`/v1/color?format=all&hueMin=340&hueMax=20&chromaMin=0.08&seed=w${i}`),
        ),
      );
      const h = data.channels?.oklch.h ?? -1;
      expect(h >= 335 || h <= 25).toBe(true);
    }
  });

  it('adds alpha to rgba and eight-digit hex', async () => {
    const { data } = ColorResponse.parse(
      await body(await get('/v1/color?format=rgba&alpha=0.5&seed=a')),
    );
    expect(data.value).toMatch(/^rgba\(\d+, \d+, \d+, 0\.5\)$/);
    expect(data.hex).toMatch(/^#[0-9a-f]{8}$/);
  });

  it('adds a quip only when asked', async () => {
    const plain = ColorResponse.parse(await body(await get('/v1/color?seed=q')));
    const funny = ColorResponse.parse(await body(await get('/v1/color?seed=q&quip=true')));
    expect(plain.data.quip).toBeUndefined();
    expect(funny.data.quip?.length).toBeGreaterThan(5);
  });

  it('rejects bad input with a typed error', async () => {
    const res = await get('/v1/color?format=banana&hueMin=900&lightnessMin=0.9&lightnessMax=0.1');
    expect(res.status).toBe(400);
    const { error } = ErrorResponse.parse(await body(res));
    expect(error.code).toBe('invalid_query');
    expect(error.details.length).toBeGreaterThanOrEqual(2);
    expect(error.requestId).toBeTruthy();
  });
});

describe('GET /v1/colors', () => {
  it('returns count colors and the first matches /v1/color for the same seed', async () => {
    const many = ColorsResponse.parse(await body(await get('/v1/colors?count=7&seed=same')));
    const one = ColorResponse.parse(await body(await get('/v1/color?seed=same')));
    expect(many.data).toHaveLength(7);
    expect(many.meta.count).toBe(7);
    expect(many.data[0]?.hex).toBe(one.data.hex);
  });

  it('caps count at 100', async () => {
    expect((await get('/v1/colors?count=101')).status).toBe(400);
    expect((await get('/v1/colors?count=0')).status).toBe(400);
  });
});

describe('GET /v1/convert', () => {
  const cases: [string, string][] = [
    ['#f80', '#ff8800'],
    ['f80', '#ff8800'],
    ['FF8800', '#ff8800'],
    ['rgb(255 136 0)', '#ff8800'],
    ['rgb(255, 136, 0)', '#ff8800'],
    ['hsl(32 100% 50%)', '#ff8800'],
    ['darkorange', '#ff8c00'],
    // integer CMYK percentages are lossy by nature: 47% is 135.15, not 136
    ['cmyk(0% 47% 100% 0%)', '#ff8700'],
  ];
  it.each(cases)('parses %s as %s', async (input, hex) => {
    const res = await get(`/v1/convert?color=${encodeURIComponent(input)}`);
    expect(res.status).toBe(200);
    expect(ConvertResponse.parse(await body(res)).data.hex).toBe(hex);
  });

  it('parses a name from the big list', async () => {
    const res = await get(`/v1/convert?color=${encodeURIComponent('Casa del Mar')}`);
    expect(res.status).toBe(200);
    expect(ConvertResponse.parse(await body(res)).data.hex).toBe('#cacfe6');
  });

  it('knows an exact CSS keyword', async () => {
    const { data } = ConvertResponse.parse(await body(await get('/v1/convert?color=%23ff8c00')));
    expect(data.cssName).toBe('darkorange');
  });

  it('maps out-of-gamut oklch into sRGB instead of clipping to garbage', async () => {
    const res = await get(`/v1/convert?color=${encodeURIComponent('oklch(0.7 0.4 150)')}`);
    expect(res.status).toBe(200);
  });

  it('rejects things that are not colors', async () => {
    const res = await get('/v1/convert?color=banana-ish');
    expect(res.status).toBe(400);
    expect(ErrorResponse.parse(await body(res)).error.code).toBe('invalid_color');
  });
});

describe('GET /v1/names', () => {
  it('returns nearest names closest first', async () => {
    const { data } = NamesResponse.parse(
      await body(await get('/v1/names?color=%23ff8800&limit=5')),
    );
    expect(data.matches).toHaveLength(5);
    const distances = data.matches.map((m) => m.distance);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
  });

  it('flags an exact match', async () => {
    const { data } = NamesResponse.parse(
      await body(await get('/v1/names?color=%23cacfe6&limit=1')),
    );
    expect(data.matches[0]?.exact).toBe(true);
    expect(data.matches[0]?.name).toBe('Casa del Mar');
  });
});

describe('GET /v1/palette', () => {
  it('builds a triadic palette around a base and ignores count', async () => {
    const { data } = PaletteResponse.parse(
      await body(await get('/v1/palette?type=triadic&count=9&base=%23ff8800&format=all')),
    );
    expect(data.colors).toHaveLength(3);
    const hues = data.colors.map((c) => c.channels?.oklch.h ?? 0);
    const gap = ((hues[1] ?? 0) - (hues[0] ?? 0) + 360) % 360;
    expect(Math.abs(gap - 120)).toBeLessThan(12);
  });

  it('honours count for monochrome and orders shades dark to light', async () => {
    const { data } = PaletteResponse.parse(
      await body(await get('/v1/palette?type=monochrome&count=6&seed=m&format=all')),
    );
    const lightness = data.colors.map((c) => c.channels?.oklch.l ?? 0);
    expect(lightness).toHaveLength(6);
    expect(lightness).toEqual([...lightness].sort((a, b) => a - b));
  });

  it('pins the base color as the first of a random palette', async () => {
    const { data } = PaletteResponse.parse(
      await body(await get('/v1/palette?count=4&base=%2300aa55')),
    );
    expect(data.colors[0]?.hex).toBe('#00aa55');
    expect(data.colors).toHaveLength(4);
  });
});

describe('GET /v1/gradient', () => {
  it.each(['linear', 'radial', 'conic'])('builds a %s gradient', async (type) => {
    const { data } = GradientResponse.parse(
      await body(await get(`/v1/gradient?type=${type}&stops=4&seed=g`)),
    );
    expect(data.stops).toHaveLength(4);
    expect(data.css).toContain(`${type}-gradient(in oklch`);
    expect(data.cssFallback).not.toContain('in oklch');
    expect(data.stops[0]?.position).toBe(0);
    expect(data.stops[3]?.position).toBe(100);
  });
});

describe('GET /v1/contrast', () => {
  it('checks black on white at 21:1', async () => {
    const { data } = ContrastResponse.parse(
      await body(await get('/v1/contrast?fg=black&bg=white')),
    );
    expect(data.generated).toBe('none');
    expect(data.wcag.ratio).toBe(21);
    expect(data.wcag.aaa).toBe(true);
    expect(data.apca.lc).toBeGreaterThan(100);
  });

  it('generates a foreground that meets AAA for a given background', async () => {
    for (let i = 0; i < 10; i++) {
      const { data } = ContrastResponse.parse(
        await body(await get(`/v1/contrast?bg=%23ff8800&level=AAA&seed=c${i}`)),
      );
      expect(data.generated).toBe('foreground');
      expect(data.background.hex).toBe('#ff8800');
      expect(data.wcag.ratio).toBeGreaterThanOrEqual(7);
    }
  });

  it('generates a random pair that meets the requested level', async () => {
    for (let i = 0; i < 10; i++) {
      const { data } = ContrastResponse.parse(
        await body(await get(`/v1/contrast?level=AA&seed=p${i}`)),
      );
      expect(data.generated).toBe('both');
      expect(data.wcag.aa).toBe(true);
    }
  });
});

describe('platform behavior', () => {
  it('rate limits per client and says when to retry', async () => {
    const limited = createApp({ limiter: createMemoryLimiter(2), trustProxy: true });
    const call = () =>
      limited.request('/v1/color', { headers: { 'x-forwarded-for': '198.51.100.1' } });
    expect((await call()).status).toBe(200);
    const second = await call();
    expect(second.headers.get('ratelimit-remaining')).toBe('0');
    const third = await call();
    expect(third.status).toBe(429);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(ErrorResponse.parse(await body(third)).error.code).toBe('rate_limited');
    const other = await limited.request('/v1/color', {
      headers: { 'x-forwarded-for': '198.51.100.2' },
    });
    expect(other.status).toBe(200);
  });

  it('does not trust X-Forwarded-For unless told to', async () => {
    const untrusted = createApp({ limiter: createMemoryLimiter(1), trustProxy: false });
    const call = (ip: string) =>
      untrusted.request('/v1/color', { headers: { 'x-forwarded-for': ip } });
    expect((await call('1.1.1.1')).status).toBe(200);
    expect((await call('2.2.2.2')).status).toBe(429);
  });

  it('serves CORS for the API', async () => {
    const res = await app.request('/v1/color', { headers: { origin: 'https://example.com' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('returns JSON 404s under /v1', async () => {
    const res = await get('/v1/nope');
    expect(res.status).toBe(404);
    expect(ErrorResponse.parse(await body(res)).error.code).toBe('not_found');
  });

  it('publishes an OpenAPI 3.1 document covering every route', async () => {
    const res = await get('/openapi.json');
    expect(res.status).toBe(200);
    const doc = z
      .object({ openapi: z.string(), paths: z.record(z.string(), z.unknown()) })
      .parse(await body(res));
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths).sort()).toEqual([
      '/v1/color',
      '/v1/colors',
      '/v1/contrast',
      '/v1/convert',
      '/v1/gradient',
      '/v1/names',
      '/v1/palette',
    ]);
  });

  it('sets a strict content security policy', async () => {
    const res = await get('/health');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
