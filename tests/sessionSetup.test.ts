import { describe, expect, it } from 'vitest';
import { parseConfig, type SessionSetupConfig } from '../src/config/schema.js';
import { AbortError } from '../src/runner/clock.js';
import type { WaitRecord } from '../src/runner/rateLimiter.js';
import type { CollectedResponse, ResponseCollectorLike } from '../src/runner/responseCollector.js';
import { matchesPrevious, runSessionSetup } from '../src/runner/sessionSetup.js';

/** Parsea `sessionSetup` con el schema real (strings y objetos → pasos normalizados). */
const setupConfig = (sessionSetup: Record<string, unknown>): SessionSetupConfig =>
  parseConfig({ botPhoneNumber: '51999999999', excel: { filePath: 'x.xlsx' }, sessionSetup }).sessionSetup;

const done = (text: string): CollectedResponse => ({
  status: 'DONE',
  messages: [{ id: text, timestamp: 0, text, kind: 'text' }],
  combinedText: text,
  latencyMs: 10,
});
const timeout: CollectedResponse = { status: 'TIMEOUT', messages: [], combinedText: '', latencyMs: null };

/** Bot con respuestas fijas por mensaje; registra lo enviado y las llamadas al rate limiter. */
function harness(replies: Record<string, CollectedResponse | Error>) {
  const sent: string[] = [];
  const limiterCalls: string[] = [];
  const logs: string[] = [];
  const collector: ResponseCollectorLike = {
    async sendAndCollect(text) {
      sent.push(text);
      const r = replies[text];
      if (r instanceof Error) throw r;
      return r ?? done(`eco: ${text}`);
    },
  };
  const rateLimiter = {
    async waitForSlot() {
      limiterCalls.push('wait');
      return { waitedMs: 0, reason: 'none' } as unknown as WaitRecord;
    },
    markIdle() {
      limiterCalls.push('idle');
    },
  };
  const run = (cfg: SessionSetupConfig, signal?: AbortSignal) =>
    runSessionSetup(cfg, { rateLimiter, collector, firstResponseTimeoutMs: 500, log: (l) => logs.push(l) }, signal);
  return { sent, limiterCalls, logs, run };
}

const MENU_STEPS = [
  'Hola',
  'Guía de productos',
  { message: 'No identificarme', ifPreviousMatches: 'no identificarme|tipo de documento' },
];

describe('matchesPrevious', () => {
  it('sin condición siempre ejecuta; con condición matchea case-insensitive y sin respuesta previa no', () => {
    expect(matchesPrevious({ message: 'x' }, null)).toBe(true);
    const step = { message: 'x', ifPreviousMatches: 'tipo de documento' };
    expect(matchesPrevious(step, 'Elige tu TIPO DE DOCUMENTO')).toBe(true);
    expect(matchesPrevious(step, 'De acuerdo, ¿cómo te puedo ayudar?')).toBe(false);
    expect(matchesPrevious(step, null)).toBe(false);
    expect(matchesPrevious({ message: 'x', ifPreviousMatches: '^de acuerdo' }, 'de acuerdo')).toBe(true);
  });
});

describe('runSessionSetup con pasos condicionales (ifPreviousMatches)', () => {
  it('ejecuta el paso cuando la respuesta anterior matchea (case-insensitive)', async () => {
    const h = harness({
      'Guía de productos': done('Para continuar elige tu Tipo de Documento:\n[Botón: DNI] [Botón: No Identificarme]'),
    });
    const r = await h.run(setupConfig({ messages: MENU_STEPS }));
    expect(h.sent).toEqual(['Hola', 'Guía de productos', 'No identificarme']);
    expect(r).toMatchObject({ messagesSent: 3, skippedSteps: 0, failure: null, stoppedEarly: false });
    expect(r.steps[2]).toMatchObject({
      status: 'DONE',
      skipped: false,
      ifPreviousMatches: 'no identificarme|tipo de documento',
    });
    expect(h.limiterCalls.filter((c) => c === 'wait')).toHaveLength(3);
  });

  it('omite el paso sin pedir turno al rate limiter ni enviar cuando la respuesta anterior NO matchea', async () => {
    const h = harness({ 'Guía de productos': done('De acuerdo, ¿cómo te puedo ayudar?') });
    const r = await h.run(setupConfig({ messages: MENU_STEPS }));

    expect(h.sent).toEqual(['Hola', 'Guía de productos']);
    // Solo 2 pasos pidieron turno: el omitido no toca el rate limiter.
    expect(h.limiterCalls).toEqual(['wait', 'idle', 'wait', 'idle']);
    expect(r).toMatchObject({ messagesSent: 2, skippedSteps: 1, failure: null, stoppedEarly: false });
    expect(r.steps[2]).toMatchObject({
      step: 3,
      message: 'No identificarme',
      status: 'SKIPPED',
      skipped: true,
      response: null,
      reason: 'respuesta previa no matchea /no identificarme|tipo de documento/i',
    });
    expect(h.logs).toContain(
      '  setup [3/3] ↷ omitido ("No identificarme" — respuesta previa no matchea /no identificarme|tipo de documento/i)',
    );
  });

  it('un paso condicional en primera posición se omite (no hay respuesta previa)', async () => {
    const h = harness({});
    const r = await h.run(setupConfig({ messages: [{ message: 'Menú', ifPreviousMatches: '.*' }, 'Hola'] }));
    expect(h.sent).toEqual(['Hola']);
    expect(r.steps[0]).toMatchObject({ status: 'SKIPPED', reason: 'no hay respuesta previa /.*/i' });
    expect(h.logs[0]).toBe('  setup [1/2] ↷ omitido ("Menú" — no hay respuesta previa /.*/i)');
  });

  it('un paso omitido no cambia la respuesta previa: el siguiente condicional se evalúa contra el último ejecutado', async () => {
    const h = harness({ Hola: done('Menú: Guía de productos | Reclamos') });
    const r = await h.run(
      setupConfig({
        messages: [
          'Hola',
          { message: 'DNI', ifPreviousMatches: 'tipo de documento' },
          { message: 'Guía de productos', ifPreviousMatches: 'guía de productos' },
        ],
      }),
    );
    expect(h.sent).toEqual(['Hola', 'Guía de productos']);
    expect(r.steps.map((s) => s.status)).toEqual(['DONE', 'SKIPPED', 'DONE']);
  });

  it('si el paso anterior terminó TIMEOUT (abortSessionOnFailure=false), el condicional se omite', async () => {
    const h = harness({ 'Guía de productos': timeout });
    const r = await h.run(setupConfig({ messages: MENU_STEPS, abortSessionOnFailure: false }));
    expect(h.sent).toEqual(['Hola', 'Guía de productos']);
    expect(r).toMatchObject({ messagesSent: 2, skippedSteps: 1, stoppedEarly: false });
    expect(r.failure).toMatchObject({ step: 2, status: 'TIMEOUT' });
    expect(r.steps[2]).toMatchObject({ status: 'SKIPPED', reason: expect.stringContaining('no hay respuesta previa') });
  });

  it('strings simples siguen funcionando igual que antes (compatibilidad)', async () => {
    const h = harness({ 'Guía de productos': done('De acuerdo') });
    const r = await h.run(setupConfig({ messages: ['Hola', 'Guía de productos', 'No identificarme'] }));
    expect(h.sent).toEqual(['Hola', 'Guía de productos', 'No identificarme']);
    expect(r).toMatchObject({ messagesSent: 3, skippedSteps: 0 });
    expect(r.steps.every((s) => s.ifPreviousMatches === null && !s.skipped)).toBe(true);
  });

  it('Ctrl+C se propaga como AbortError', async () => {
    const h = harness({ 'Guía de productos': new AbortError() });
    await expect(h.run(setupConfig({ messages: MENU_STEPS }))).rejects.toBeInstanceOf(AbortError);
  });
});
