import path from 'node:path';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/schema.js';
import { generateMockExcel, MOCK_INSTRUCTIONS_SHEET_NAME, MOCK_SHEET_NAME } from '../src/excel/mockGenerator.js';
import { loadTestRows, saveRowResult } from '../src/excel/workbook.js';
import { FastForwardClock } from '../src/runner/clock.js';
import { estimateRun } from '../src/runner/estimate.js';
import { planSessions } from '../src/runner/sessionPlanner.js';
import { ABORTED_TURN_DETAIL, formatSummary, type RunSummary, runTests } from '../src/runner/testRunner.js';
import { FAST_MOCK_TIMING, MockWhatsAppTransport, type MockTransportOptions } from '../src/transport/mockTransport.js';
import { makeConfig, makeTmpDir } from './helpers.js';

interface SetupOptions {
  sessionReset?: Record<string, unknown>;
  sessionSetup?: Record<string, unknown>;
  mock?: MockTransportOptions;
  resume?: boolean;
  /** Filas a marcar DONE antes de ejecutar. */
  preDone?: number[];
}

async function setup(opts: SetupOptions = {}) {
  const dir = await makeTmpDir();
  const file = path.join(dir, 'mock.xlsx');
  await generateMockExcel(file);
  const config: AppConfig = makeConfig(
    {
      response: { firstResponseTimeoutMs: 200, settleWindowMs: 30 },
      sessionReset: opts.sessionReset ?? { strategy: 'command', resetCommand: 'reiniciar' },
      ...(opts.sessionSetup ? { sessionSetup: opts.sessionSetup } : {}),
    },
    file,
  );
  for (const r of opts.preDone ?? []) {
    await saveRowResult(file, MOCK_SHEET_NAME, config.excel.columns, r, { status: 'DONE', botResponse: 'previa' });
  }
  const clock = FastForwardClock.virtual();
  const transport = new MockWhatsAppTransport({
    clock,
    ...FAST_MOCK_TIMING,
    resetCommand: config.sessionReset.resetCommand ?? 'reiniciar',
    sessionTimeoutMs: config.sessionReset.sessionTimeoutMs,
    ...opts.mock,
  });
  const loaded = await loadTestRows(config);
  const plan = planSessions(loaded.rows, { resume: opts.resume ?? false });
  const logs: string[] = [];
  const run = (signal?: AbortSignal) =>
    runTests(plan, {
      config,
      sheetName: loaded.sheetName,
      transport,
      clock,
      random: () => 0,
      log: (l) => logs.push(l),
      ...(signal ? { signal } : {}),
    });
  return { file, config, clock, transport, plan, logs, run };
}

/** Lee la hoja de resultados como objetos por case_id. */
async function readResults(file: string) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet(MOCK_SHEET_NAME)!;
  const header = (ws.getRow(1).values as unknown[]).map((v) => String(v ?? ''));
  const col = (name: string) => header.indexOf(name);
  const out: Record<string, Record<string, unknown>> = {};
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const get = (name: string) => row.getCell(col(name)).value;
    out[String(get('case_id'))] = {
      row: n,
      status: get('status'),
      botResponse: get('bot_response'),
      latencyMs: get('latency_ms'),
      messageCount: get('message_count'),
      timestamp: get('timestamp'),
      errorDetail: get('error_detail'),
    };
  });
  return { out, otherSheet: wb.getWorksheet(MOCK_INSTRUCTIONS_SHEET_NAME) };
}

const sumsToTotal = (s: RunSummary) => expect(s.done + s.timeout + s.error + s.skipped + s.notRun).toBe(s.total);

describe('runTests (end-to-end con Excel temporal + MockWhatsAppTransport)', () => {
  it('ejecuta todo el mock y escribe respuestas (multi-mensaje y listas) en el Excel', async () => {
    const t = await setup();
    const summary = await t.run();

    expect(summary).toMatchObject({ total: 8, done: 8, timeout: 0, error: 0, skipped: 0, notRun: 0, aborted: false });
    expect(summary.sessionsCompleted).toBe(5);
    sumsToTotal(summary);

    const { out, otherSheet } = await readResults(t.file);
    for (const r of Object.values(out)) {
      expect(r.status).toBe('DONE');
      expect(typeof r.latencyMs).toBe('number');
      expect(String(r.timestamp)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(r.errorDetail).toBeNull();
    }
    expect(out['OT-001']).toMatchObject({ messageCount: 2 });
    expect(String(out['OT-001']?.botResponse)).toContain('\n\n---\n\n');
    expect(String(out['OT-003']?.botResponse)).toContain('📋 *Menú de opciones*');
    expect(out['MT-RECLAMO-2']).toMatchObject({ messageCount: 3 });
    expect(otherSheet?.getCell('A1').value).toBe('Cómo usar este archivo con val-wpp');
    expect(t.transport.isConnected).toBe(false);
  });

  it('one-turn con reset entre sesiones (command): nunca después de la última sesión', async () => {
    const t = await setup();
    const summary = await t.run();
    expect(summary.resets).toBe(4);
    expect(t.transport.resetsByCommand).toBe(4);
    const sent = t.transport.sentMessages;
    expect(sent.at(-1)).toBe('Llegó incompleto, faltó una bebida');
    expect(sent.slice(0, 3)).toEqual(['¿Cuál es su horario de atención?', 'reiniciar', '¿Dónde están ubicados?']);
  });

  it('el número de resets coincide con estimateRun (dry-run) para cada estrategia', async () => {
    for (const sessionReset of [
      { strategy: 'command', resetCommand: 'reiniciar' },
      { strategy: 'hybrid', resetCommand: 'reiniciar', hybridCooldownMs: 1000 },
      { strategy: 'timeout' },
      { strategy: 'none' },
    ]) {
      const t = await setup({ sessionReset });
      const est = estimateRun(t.plan.sessions, t.config);
      const summary = await t.run();
      const sendsCommand = sessionReset.strategy === 'command' || sessionReset.strategy === 'hybrid';
      expect(summary.resets).toBe(sessionReset.strategy === 'none' ? 0 : 4);
      expect(est.resetMessages).toBe(sendsCommand ? summary.resets : 0);
      expect(t.transport.sentMessages.filter((m) => m === 'reiniciar')).toHaveLength(est.resetMessages);
      expect(est.totalMessages).toBe(t.transport.sentMessages.length);
    }
  });

  it('reset por timeout: espera sessionTimeoutMs entre sesiones y el bot olvida la conversación', async () => {
    const t = await setup({ sessionReset: { strategy: 'timeout', sessionTimeoutMs: 180_000 } });
    const summary = await t.run();
    expect(summary.resets).toBe(4);
    expect(t.clock.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(4 * 180_000);
    expect(t.transport.resetsByTimeout).toBe(4);
    expect(t.transport.sentMessages).not.toContain('reiniciar');
  });

  it('multi-turn mantiene el contexto: sin reset entre turnos de la misma sesión', async () => {
    const t = await setup();
    await t.run();
    const sent = t.transport.sentMessages;
    const i = sent.indexOf('Hola, quiero hacer un pedido');
    expect(sent.slice(i, i + 3)).toEqual([
      'Hola, quiero hacer un pedido',
      'Quiero 2 pizzas medianas de pepperoni',
      'Confirmo, envíenlo a mi dirección registrada',
    ]);
    const { out } = await readResults(t.file);
    // El turno 3 solo puede confirmar el pedido si el bot recuerda el turno 2.
    expect(String(out['MT-PEDIDO-3']?.botResponse)).toContain('Pedido confirmado: 2 pizzas medianas de pepperoni');
    expect(String(out['MT-RECLAMO-2']?.botResponse)).toContain('«Tengo un problema con mi último pedido»');
  });

  it('si un turno multi-turn falla, los restantes se marcan ERROR sin enviarse y se sigue con la siguiente sesión', async () => {
    const t = await setup({
      mock: { override: (text) => (text.startsWith('Quiero 2 pizzas') ? null : undefined) },
    });
    const summary = await t.run();
    expect(summary).toMatchObject({ done: 6, timeout: 1, error: 1, aborted: false });
    sumsToTotal(summary);

    const { out } = await readResults(t.file);
    expect(out['MT-PEDIDO-1']?.status).toBe('DONE');
    expect(out['MT-PEDIDO-2']).toMatchObject({ status: 'TIMEOUT', botResponse: null, messageCount: 0 });
    expect(String(out['MT-PEDIDO-2']?.errorDetail)).toContain('Sin respuesta del bot en 200 ms');
    expect(out['MT-PEDIDO-3']).toMatchObject({ status: 'ERROR', errorDetail: ABORTED_TURN_DETAIL });
    expect(out['OT-003']?.status).toBe('DONE');
    expect(t.transport.sentMessages).not.toContain('Confirmo, envíenlo a mi dirección registrada');
    // Tras la sesión fallida igual se resetea antes de la siguiente.
    expect(summary.resets).toBe(4);
  });

  it('un error de envío en one-turn se registra como ERROR y la ejecución continúa', async () => {
    const t = await setup({ mock: { failSend: (text) => text.startsWith('¿Dónde') } });
    const summary = await t.run();
    expect(summary).toMatchObject({ done: 7, error: 1 });
    const { out } = await readResults(t.file);
    expect(out['OT-002']).toMatchObject({ status: 'ERROR' });
    expect(String(out['OT-002']?.errorDetail)).toContain('Fallo simulado de red');
  });

  it('--resume salta sesiones ya DONE y re-ejecuta completa la multi-turn incompleta', async () => {
    // OT-001 (fila 2) DONE; S-PEDIDO T1–T2 (filas 4–5) DONE pero T3 no; S-RECLAMO (filas 8–9) completa.
    const t = await setup({ resume: true, preDone: [2, 4, 5, 8, 9] });
    const summary = await t.run();
    expect(summary).toMatchObject({ total: 8, done: 5, skipped: 3, notRun: 0, sessionsCompleted: 3, resets: 2 });
    sumsToTotal(summary);

    const prompts = t.transport.sentMessages.filter((m) => m !== 'reiniciar');
    expect(prompts).toEqual([
      '¿Dónde están ubicados?',
      'Hola, quiero hacer un pedido',
      'Quiero 2 pizzas medianas de pepperoni',
      'Confirmo, envíenlo a mi dirección registrada',
      '¿Me pueden mostrar el menú de opciones?',
    ]);
    const { out } = await readResults(t.file);
    expect(out['OT-001']?.botResponse).toBe('previa');
    expect(out['MT-RECLAMO-1']?.botResponse).toBe('previa');
    expect(String(out['MT-PEDIDO-1']?.botResponse)).toContain('Vamos con tu pedido');
  });

  it('abort (SIGINT): se detiene, desconecta, deja pendiente lo no ejecutado y el Excel sigue válido', async () => {
    const ac = new AbortController();
    const t = await setup({
      mock: {
        override: (text) => {
          if (text.startsWith('Quiero 2 pizzas')) ac.abort();
          return undefined;
        },
      },
    });
    const summary = await t.run(ac.signal);
    expect(summary.aborted).toBe(true);
    // Hechos: OT-001, OT-002, PEDIDO T1. El T2 en curso no se guarda.
    expect(summary).toMatchObject({ done: 3, notRun: 5 });
    sumsToTotal(summary);
    expect(t.transport.isConnected).toBe(false);
    expect(formatSummary(summary)).toContain('PARCIAL');

    const { out } = await readResults(t.file);
    expect(out['MT-PEDIDO-1']?.status).toBe('DONE');
    expect(out['MT-PEDIDO-2']?.status).toBeNull();
    expect(out['OT-003']?.status).toBeNull();

    // Y con --resume la sesión incompleta se re-ejecuta completa.
    const loaded = await loadTestRows(t.config);
    const resumed = planSessions(loaded.rows, { resume: true });
    expect(resumed.sessions.map((s) => [s.id, s.rerunIncomplete])).toEqual([
      ['S-PEDIDO', true],
      ['OT-003', false],
      ['S-RECLAMO', false],
    ]);
  });

  it('con la señal ya abortada no se conecta ni envía nada', async () => {
    const t = await setup();
    const ac = new AbortController();
    ac.abort();
    const summary = await t.run(ac.signal);
    expect(summary).toMatchObject({ aborted: true, done: 0, notRun: 8 });
    expect(t.transport.sentMessages).toEqual([]);
  });

  it('respeta el rate limit entre todos los mensajes (incluidos los resets)', async () => {
    const t = await setup();
    await t.run();
    // 8 prompts + 4 resets = 12 mensajes → 11 pausas de minDelay (4 s, jitter 0) con reloj virtual.
    expect(t.clock.sleeps).toHaveLength(11);
    expect(t.clock.sleeps.every((ms) => ms === 4000)).toBe(true);
  });
});

const SETUP = ['Hola', 'Guía de productos', 'No identificarme'];

/** Override del mock que falla (null = sin respuesta) la n-ésima vez que se envía `step`. */
function failNth(step: string, n: number, onFail?: () => void) {
  let seen = 0;
  return (text: string) => {
    if (text !== step) return undefined;
    seen += 1;
    if (seen !== n) return undefined;
    onFail?.();
    return null;
  };
}

describe('runTests con sessionSetup', () => {
  it('envía los pasos previos al inicio de cada sesión (one-turn y multi-turn) sin escribirlos en el Excel', async () => {
    const t = await setup({ sessionSetup: { messages: SETUP } });
    const est = estimateRun(t.plan.sessions, t.config);
    const summary = await t.run();

    expect(summary).toMatchObject({ total: 8, done: 8, error: 0, resets: 4, setupMessagesSent: 15, setupFailures: 0 });
    sumsToTotal(summary);

    const sent = t.transport.sentMessages;
    expect(sent.slice(0, 6)).toEqual([...SETUP, '¿Cuál es su horario de atención?', 'reiniciar', 'Hola']);
    // Multi-turn: el setup va una sola vez antes del T1, nunca entre turnos.
    const i = sent.indexOf('Hola, quiero hacer un pedido');
    expect(sent.slice(i - 3, i + 3)).toEqual([
      ...SETUP,
      'Hola, quiero hacer un pedido',
      'Quiero 2 pizzas medianas de pepperoni',
      'Confirmo, envíenlo a mi dirección registrada',
    ]);
    expect(sent.filter((m) => m === 'No identificarme')).toHaveLength(5);
    // Lo que envía el runner coincide con lo que estima el dry-run.
    expect(est).toMatchObject({ setupMessages: 15, totalMessages: sent.length });

    // El Excel sigue teniendo solo las 8 filas de prueba, y la respuesta es la del prompt, no la del setup.
    const { out } = await readResults(t.file);
    expect(Object.keys(out)).toHaveLength(8);
    expect(String(out['OT-001']?.botResponse)).toContain('horario');
    expect(String(out['OT-001']?.botResponse)).not.toContain('cómo te puedo ayudar');
    expect(String(out['MT-PEDIDO-3']?.botResponse)).toContain('Pedido confirmado');

    expect(t.logs).toContain('  setup [1/3] → "Hola"');
    expect(t.logs).toContain('  setup [3/3] → "No identificarme"');
    expect(t.logs.some((l) => l.startsWith('  setup [3/3] ← DONE') && l.includes('cómo te puedo ayudar'))).toBe(true);
    expect(formatSummary(summary)).toContain('Setup:      15 mensaje(s) previos enviados · 0 sesión(es) con fallo');
  });

  it('cada paso de setup pasa por el rate limiter', async () => {
    const t = await setup({ sessionSetup: { messages: SETUP } });
    await t.run();
    // 15 setup + 8 prompts + 4 resets = 27 mensajes → 26 pausas (batch de 20 → una es el cooldown de 60 s).
    expect(t.transport.sentMessages).toHaveLength(27);
    expect(t.clock.sleeps).toHaveLength(26);
    expect(t.clock.sleeps.filter((ms) => ms === 4000)).toHaveLength(25);
    expect(t.clock.sleeps.filter((ms) => ms === 60_000)).toHaveLength(1);
  });

  it('abortSessionOnFailure=true: si un paso falla, todos los turnos de la sesión quedan ERROR sin enviarse', async () => {
    // Falla "Guía de productos" en la 3.ª sesión (S-PEDIDO, 3 turnos).
    const t = await setup({
      sessionSetup: { messages: SETUP },
      mock: { override: failNth('Guía de productos', 3) },
    });
    const summary = await t.run();

    expect(summary).toMatchObject({ done: 5, timeout: 0, error: 3, resets: 4, setupFailures: 1, aborted: false });
    // El paso 3 de la sesión fallida no se envía; el paso 2 sí se envió (terminó en TIMEOUT).
    expect(summary.setupMessagesSent).toBe(14);
    sumsToTotal(summary);

    const sent = t.transport.sentMessages;
    expect(sent.filter((m) => m === 'No identificarme')).toHaveLength(4);
    expect(sent).not.toContain('Hola, quiero hacer un pedido');

    const { out } = await readResults(t.file);
    const detail = 'Aborted: session setup step 2/3 ("Guía de productos") failed: sin respuesta del bot en 200 ms';
    for (const id of ['MT-PEDIDO-1', 'MT-PEDIDO-2', 'MT-PEDIDO-3']) {
      expect(out[id]).toMatchObject({ status: 'ERROR', errorDetail: detail, botResponse: null });
    }
    // Las sesiones siguientes se ejecutan normalmente (reset + setup de nuevo).
    expect(out['OT-003']?.status).toBe('DONE');
    expect(out['MT-RECLAMO-2']?.status).toBe('DONE');
    expect(t.logs).toContain('  setup [2/3] ← TIMEOUT: sin respuesta del bot en 200 ms');
  });

  it('abortSessionOnFailure=true con error de envío en un paso de una sesión one-turn', async () => {
    let n = 0;
    const t = await setup({
      sessionSetup: { messages: SETUP },
      mock: { failSend: (text) => text === 'Hola' && ++n === 1 },
    });
    const summary = await t.run();
    expect(summary).toMatchObject({ done: 7, error: 1, setupFailures: 1 });
    sumsToTotal(summary);
    const { out } = await readResults(t.file);
    expect(out['OT-001']?.status).toBe('ERROR');
    expect(String(out['OT-001']?.errorDetail)).toMatch(
      /^Aborted: session setup step 1\/3 \("Hola"\) failed: error al enviar: Fallo simulado de red/,
    );
    expect(t.transport.sentMessages).not.toContain('¿Cuál es su horario de atención?');
  });

  it('abortSessionOnFailure=false: registra el aviso y continúa con el resto del setup y los turnos', async () => {
    const t = await setup({
      sessionSetup: { messages: SETUP, abortSessionOnFailure: false },
      mock: { override: failNth('Guía de productos', 3) },
    });
    const summary = await t.run();
    expect(summary).toMatchObject({ done: 8, error: 0, setupFailures: 1, setupMessagesSent: 15 });
    sumsToTotal(summary);
    expect(t.transport.sentMessages.filter((m) => m === 'No identificarme')).toHaveLength(5);
    expect(t.transport.sentMessages).toContain('Hola, quiero hacer un pedido');
    expect(t.logs).toContain('  setup: aviso — se continúa igual (abortSessionOnFailure: false)');
    const { out } = await readResults(t.file);
    expect(out['MT-PEDIDO-1']?.status).toBe('DONE');
  });

  it('Ctrl+C durante el setup: se detiene limpio, sin guardar como ERROR las filas pendientes', async () => {
    const ac = new AbortController();
    const t = await setup({
      sessionSetup: { messages: SETUP },
      mock: { override: failNth('Guía de productos', 3, () => ac.abort()) },
    });
    const summary = await t.run(ac.signal);

    expect(summary).toMatchObject({ aborted: true, done: 2, error: 0, notRun: 6, setupFailures: 0 });
    sumsToTotal(summary);
    expect(t.transport.isConnected).toBe(false);
    expect(t.transport.sentMessages).not.toContain('Hola, quiero hacer un pedido');

    const { out } = await readResults(t.file);
    for (const id of ['MT-PEDIDO-1', 'MT-PEDIDO-2', 'MT-PEDIDO-3', 'OT-003']) expect(out[id]?.status).toBeNull();

    const resumed = planSessions((await loadTestRows(t.config)).rows, { resume: true });
    expect(resumed.sessions.map((s) => s.id)).toEqual(['S-PEDIDO', 'OT-003', 'S-RECLAMO']);
  });

  it('sin sessionSetup no envía pasos previos ni los muestra en el resumen', async () => {
    const t = await setup();
    const summary = await t.run();
    expect(summary).toMatchObject({ setupMessagesSent: 0, setupFailures: 0 });
    expect(t.transport.sentMessages).not.toContain('No identificarme');
    expect(formatSummary(summary)).not.toContain('Setup:');
  });

  it('paso condicional: solo envía "No identificarme" cuando el bot pide el documento', async () => {
    const conditionalSetup = [
      'Hola',
      'Guía de productos',
      { message: 'No identificarme', ifPreviousMatches: 'no identificarme|tipo de documento' },
    ];
    const t = await setup({ sessionSetup: { messages: conditionalSetup } });
    const est = estimateRun(t.plan.sessions, t.config);
    const summary = await t.run();

    // 1.ª sesión: el bot pide documento → se envía. Sesiones 2–5: el bot ya recuerda al visitante → se omite.
    expect(summary).toMatchObject({ done: 8, error: 0, setupFailures: 0, setupMessagesSent: 11, setupStepsSkipped: 4 });
    sumsToTotal(summary);
    const sent = t.transport.sentMessages;
    expect(sent.filter((m) => m === 'No identificarme')).toHaveLength(1);
    expect(sent.slice(0, 4)).toEqual(['Hola', 'Guía de productos', 'No identificarme', '¿Cuál es su horario de atención?']);
    // La estimación es el peor caso (todos los pasos), nunca menor que lo enviado.
    expect(est.setupMessages).toBe(15);
    expect(est.totalMessages).toBe(sent.length + 4);

    expect(
      t.logs.filter((l) => l.startsWith('  setup [3/3] ↷ omitido ("No identificarme" — respuesta previa no matchea')),
    ).toHaveLength(4);
    expect(t.logs.some((l) => l.includes('No encontré respuesta'))).toBe(false);
    expect(formatSummary(summary)).toContain(
      'Setup:      11 mensaje(s) previos enviados · 4 paso(s) condicional(es) omitido(s) · 0 sesión(es) con fallo',
    );
  });

  it('sin condición, "No identificarme" se envía siempre y el bot simulado responde "No encontré respuesta"', async () => {
    const t = await setup({ sessionSetup: { messages: SETUP } });
    const summary = await t.run();
    expect(summary.setupStepsSkipped).toBe(0);
    expect(t.transport.sentMessages.filter((m) => m === 'No identificarme')).toHaveLength(5);
    expect(t.logs.filter((l) => l.startsWith('  setup [3/3] ← DONE') && l.includes('No encontré respuesta'))).toHaveLength(4);
  });
});
