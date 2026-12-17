import { describe, expect, it } from 'vitest';
import { AbortError, FastForwardClock } from '../src/runner/clock.js';
import { HOUR_MS, RateLimiter, type RateLimitConfig } from '../src/runner/rateLimiter.js';

const cfg = (over: Partial<RateLimitConfig> = {}): RateLimitConfig => ({
  minDelayMs: 1000,
  jitterMs: 0,
  batchSize: 1000,
  batchCooldownMs: 0,
  maxMessagesPerHour: 10_000,
  ...over,
});

async function slots(limiter: RateLimiter, n: number) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await limiter.waitForSlot());
  return out;
}

describe('RateLimiter', () => {
  it('el primer mensaje no espera; los siguientes esperan minDelay + jitter', async () => {
    const clock = FastForwardClock.virtual();
    const limiter = new RateLimiter(cfg({ minDelayMs: 4000, jitterMs: 2000 }), { clock, random: () => 0.5 });
    const [first, second] = await slots(limiter, 2);
    expect(first).toEqual({ messageNumber: 1, waitedMs: 0, reason: null, jitterMs: 0 });
    // floor(0.5 * 2001) = 1000
    expect(second).toEqual({ messageNumber: 2, waitedMs: 5000, reason: 'minDelay', jitterMs: 1000 });
    expect(clock.sleeps).toEqual([5000]);
  });

  it('el jitter cubre 0..jitterMs inclusive', async () => {
    for (const [r, expected] of [
      [0, 4000],
      [0.99999, 6000],
    ] as const) {
      const clock = FastForwardClock.virtual();
      const limiter = new RateLimiter(cfg({ minDelayMs: 4000, jitterMs: 2000 }), { clock, random: () => r });
      const [, second] = await slots(limiter, 2);
      expect(second?.waitedMs).toBe(expected);
    }
  });

  it('la pausa se cuenta desde markIdle()/la última actividad: si ya pasó, no espera', async () => {
    const clock = FastForwardClock.virtual();
    const limiter = new RateLimiter(cfg({ minDelayMs: 4000 }), { clock });
    await limiter.waitForSlot();
    clock.advance(3000); // el bot tardó 3 s en responder
    limiter.markIdle();
    clock.advance(1500);
    expect((await limiter.waitForSlot()).waitedMs).toBe(2500);
    clock.advance(10_000);
    expect(await limiter.waitForSlot()).toMatchObject({ waitedMs: 0, reason: null });
  });

  it('batch cooldown exacto cada batchSize mensajes', async () => {
    const clock = FastForwardClock.virtual();
    const limiter = new RateLimiter(cfg({ batchSize: 3, batchCooldownMs: 10_000 }), { clock });
    const records = await slots(limiter, 8);
    expect(records.map((r) => r.waitedMs)).toEqual([0, 1000, 1000, 10_000, 1000, 1000, 10_000, 1000]);
    expect(records.map((r) => r.reason)).toEqual([
      null, 'minDelay', 'minDelay', 'batchCooldown', 'minDelay', 'minDelay', 'batchCooldown', 'minDelay',
    ]);
    expect(clock.now()).toBe(25_000);
  });

  it('un cooldown menor que minDelay+jitter no acorta la pausa', async () => {
    const clock = FastForwardClock.virtual();
    const limiter = new RateLimiter(cfg({ batchSize: 2, batchCooldownMs: 500 }), { clock });
    expect((await slots(limiter, 3)).map((r) => [r.waitedMs, r.reason])).toEqual([
      [0, null],
      [1000, 'minDelay'],
      [1000, 'minDelay'],
    ]);
  });

  it('cuota deslizante: con maxMessagesPerHour en la última hora espera a que expire el más antiguo', async () => {
    const clock = FastForwardClock.virtual();
    const limiter = new RateLimiter(cfg({ maxMessagesPerHour: 3 }), { clock });
    const records = await slots(limiter, 5);
    // Envíos en 0, 1000, 2000 → el 4.º debe esperar hasta 0 + 1h.
    expect(records[3]).toMatchObject({ waitedMs: HOUR_MS - 2000, reason: 'hourlyQuota' });
    // El 5.º: la ventana libera en 1000 + 1h = justo minDelay después del 4.º.
    expect(records[4]).toMatchObject({ waitedMs: 1000 });
    expect(clock.now()).toBe(HOUR_MS + 1000);
    // El 6.º: la ventana [2000, 1h, 1h+1000] libera en 2000 + 1h.
    expect(await limiter.waitForSlot()).toMatchObject({ waitedMs: 1000 });
  });

  it('la cuota es deslizante: envíos de hace más de 1 hora no cuentan', async () => {
    const clock = FastForwardClock.virtual();
    const limiter = new RateLimiter(cfg({ maxMessagesPerHour: 2 }), { clock });
    await slots(limiter, 2);
    clock.advance(HOUR_MS);
    expect(await limiter.waitForSlot()).toMatchObject({ waitedMs: 0, reason: null });
    expect(limiter.messagesSent).toBe(3);
  });

  it('abortar durante la espera rechaza con AbortError y no consume el turno', async () => {
    const clock = FastForwardClock.virtual();
    const limiter = new RateLimiter(cfg(), { clock });
    await limiter.waitForSlot();
    const ac = new AbortController();
    const p = limiter.waitForSlot(ac.signal);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(AbortError);
    expect(limiter.messagesSent).toBe(1);
  });
});
