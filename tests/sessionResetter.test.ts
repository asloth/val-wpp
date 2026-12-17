import { describe, expect, it, vi } from 'vitest';
import { AbortError, FastForwardClock } from '../src/runner/clock.js';
import { RateLimiter } from '../src/runner/rateLimiter.js';
import type { CollectedResponse } from '../src/runner/responseCollector.js';
import { type SessionResetConfig, SessionResetter } from '../src/runner/sessionResetter.js';

const DONE: CollectedResponse = {
  status: 'DONE',
  messages: [{ id: '1', timestamp: 0, text: 'Reiniciado', kind: 'text' }],
  combinedText: 'Reiniciado',
  latencyMs: 10,
};
const TIMEOUT: CollectedResponse = { status: 'TIMEOUT', messages: [], combinedText: '', latencyMs: null };

function setup(over: Partial<SessionResetConfig>, response: CollectedResponse = DONE) {
  const config: SessionResetConfig = {
    strategy: 'none',
    resetCommand: 'reiniciar',
    sessionTimeoutMs: 180_000,
    hybridCooldownMs: 5000,
    ...over,
  };
  const clock = FastForwardClock.virtual();
  const limiter = new RateLimiter(
    { minDelayMs: 4000, jitterMs: 0, batchSize: 20, batchCooldownMs: 0, maxMessagesPerHour: 120 },
    { clock },
  );
  const waitForSlot = vi.spyOn(limiter, 'waitForSlot');
  const markIdle = vi.spyOn(limiter, 'markIdle');
  const collector = { sendAndCollect: vi.fn(async () => response) };
  const logs: string[] = [];
  const resetter = new SessionResetter(config, { rateLimiter: limiter, collector, clock, log: (l) => logs.push(l) });
  return { resetter, clock, limiter, waitForSlot, markIdle, collector, logs };
}

describe('SessionResetter', () => {
  it('none: no espera ni envía nada', async () => {
    const t = setup({ strategy: 'none' });
    expect(await t.resetter.reset()).toEqual({ strategy: 'none', durationMs: 0, commandSent: false, response: null });
    expect(t.clock.sleeps).toEqual([]);
    expect(t.collector.sendAndCollect).not.toHaveBeenCalled();
  });

  it('timeout: espera sessionTimeoutMs en tramos e informa el progreso, sin enviar mensajes', async () => {
    const t = setup({ strategy: 'timeout', sessionTimeoutMs: 75_000 });
    const rec = await t.resetter.reset();
    expect(rec).toMatchObject({ strategy: 'timeout', durationMs: 75_000, commandSent: false });
    expect(t.clock.sleeps).toEqual([30_000, 30_000, 15_000]);
    expect(t.logs.filter((l) => l.includes('faltan'))).toHaveLength(2);
    expect(t.collector.sendAndCollect).not.toHaveBeenCalled();
    expect(t.waitForSlot).not.toHaveBeenCalled();
  });

  it('timeout: se puede abortar durante la espera', async () => {
    const t = setup({ strategy: 'timeout' });
    const ac = new AbortController();
    const p = t.resetter.reset(ac.signal);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(AbortError);
  });

  it('command: pide turno al rate limiter, envía resetCommand y espera la respuesta', async () => {
    const t = setup({ strategy: 'command' });
    await t.limiter.waitForSlot(); // ya se envió un mensaje antes: el reset debe respetar minDelay
    const rec = await t.resetter.reset();
    expect(t.collector.sendAndCollect).toHaveBeenCalledWith('reiniciar', undefined);
    expect(t.waitForSlot).toHaveBeenCalledTimes(2);
    expect(t.markIdle).toHaveBeenCalledTimes(1);
    expect(t.limiter.messagesSent).toBe(2);
    expect(rec).toMatchObject({ strategy: 'command', commandSent: true, response: DONE, durationMs: 4000 });
    expect(t.clock.sleeps).toEqual([4000]);
  });

  it('command: si el bot no responde al reset, se registra y no falla', async () => {
    const t = setup({ strategy: 'command' }, TIMEOUT);
    const rec = await t.resetter.reset();
    expect(rec.response?.status).toBe('TIMEOUT');
    expect(t.logs.some((l) => l.includes('no respondió'))).toBe(true);
  });

  it('hybrid: comando + hybridCooldownMs', async () => {
    const t = setup({ strategy: 'hybrid', hybridCooldownMs: 7000 });
    const rec = await t.resetter.reset();
    expect(t.collector.sendAndCollect).toHaveBeenCalledWith('reiniciar', undefined);
    expect(t.clock.sleeps).toEqual([7000]);
    expect(rec).toMatchObject({ strategy: 'hybrid', commandSent: true, durationMs: 7000 });
  });
});
