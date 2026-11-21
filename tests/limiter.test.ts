import { describe, expect, it } from 'vitest';
import {
  LimiterOpenError,
  withBreaker,
  type LimitResult,
  type Limiter,
} from '../src/middleware/rate-limit.js';

const OK: LimitResult = { success: true, limit: 60, remaining: 59, resetAt: 0 };

function flaky(): { limiter: Limiter; calls: () => number; setDown: (down: boolean) => void } {
  let down = false;
  let calls = 0;
  return {
    limiter: {
      check() {
        calls += 1;
        return down ? Promise.reject(new Error('redis down')) : Promise.resolve(OK);
      },
    },
    calls: () => calls,
    setDown: (value) => {
      down = value;
    },
  };
}

describe('withBreaker', () => {
  it('opens after the threshold and stops calling the backend', async () => {
    const backend = flaky();
    backend.setDown(true);
    const t = 0;
    const limiter = withBreaker(backend.limiter, { threshold: 3, cooldownMs: 1000, now: () => t });

    for (let i = 0; i < 3; i += 1) await expect(limiter.check('k')).rejects.toThrow('redis down');
    expect(backend.calls()).toBe(3);

    await expect(limiter.check('k')).rejects.toBeInstanceOf(LimiterOpenError);
    await expect(limiter.check('k')).rejects.toBeInstanceOf(LimiterOpenError);
    expect(backend.calls()).toBe(3);
  });

  it('lets one probe through after the cooldown and closes on success', async () => {
    const backend = flaky();
    backend.setDown(true);
    let t = 0;
    const limiter = withBreaker(backend.limiter, { threshold: 1, cooldownMs: 1000, now: () => t });
    await expect(limiter.check('k')).rejects.toThrow('redis down');

    t = 1000;
    backend.setDown(false);
    await expect(limiter.check('k')).resolves.toEqual(OK);
    await expect(limiter.check('k')).resolves.toEqual(OK);
    expect(backend.calls()).toBe(3);
  });

  it('reopens when the probe fails, and admits only one probe at a time', async () => {
    const backend = flaky();
    backend.setDown(true);
    let t = 0;
    const limiter = withBreaker(backend.limiter, { threshold: 1, cooldownMs: 1000, now: () => t });
    await expect(limiter.check('k')).rejects.toThrow('redis down');

    t = 1000;
    const results = await Promise.allSettled([limiter.check('k'), limiter.check('k')]);
    expect(backend.calls()).toBe(2);
    expect(results[1].status).toBe('rejected');

    await expect(limiter.check('k')).rejects.toBeInstanceOf(LimiterOpenError);
  });

  it('a success resets the failure count', async () => {
    const backend = flaky();
    const limiter = withBreaker(backend.limiter, { threshold: 2 });
    backend.setDown(true);
    await expect(limiter.check('k')).rejects.toThrow();
    backend.setDown(false);
    await limiter.check('k');
    backend.setDown(true);
    await expect(limiter.check('k')).rejects.toThrow('redis down');
    await expect(limiter.check('k')).rejects.toThrow('redis down');
    await expect(limiter.check('k')).rejects.toBeInstanceOf(LimiterOpenError);
  });
});
