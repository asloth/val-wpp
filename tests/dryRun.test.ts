import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { generateMockExcel, MOCK_SHEET_NAME } from '../src/excel/mockGenerator.js';
import { saveRowResult } from '../src/excel/workbook.js';
import { dryRun } from '../src/runner/dryRun.js';
import { estimateRun, formatDuration } from '../src/runner/estimate.js';
import { PlanValidationError, planSessions } from '../src/runner/sessionPlanner.js';
import { makeConfig, makeTmpDir, row } from './helpers.js';

const oneTurns = (n: number) =>
  planSessions(Array.from({ length: n }, (_, i) => row({ caseId: `C${i}`, mode: 'one-turn' }))).sessions;

/** Mismo orden que el mock: OT, OT, multi(3), OT, multi(2) → 5 sesiones, 8 prompts. */
const mockLikeSessions = () =>
  planSessions([
    row({ caseId: 'OT-1', mode: 'one-turn' }),
    row({ caseId: 'OT-2', mode: 'one-turn' }),
    row({ caseId: 'P1', mode: 'multi-turn', sessionId: 'P', turn: 1 }),
    row({ caseId: 'P2', mode: 'multi-turn', sessionId: 'P', turn: 2 }),
    row({ caseId: 'P3', mode: 'multi-turn', sessionId: 'P', turn: 3 }),
    row({ caseId: 'OT-3', mode: 'one-turn' }),
    row({ caseId: 'R1', mode: 'multi-turn', sessionId: 'R', turn: 1 }),
    row({ caseId: 'R2', mode: 'multi-turn', sessionId: 'R', turn: 2 }),
  ]).sessions;

// Defaults: minDelay 4s, settle 4s, sessionTimeout 180s, hybridCooldown 5s, batch 20 / 60s, 120/h.
describe('estimateRun', () => {
  it('timeout (default): espera sessionTimeoutMs entre sesiones, no antes de la primera', () => {
    const est = estimateRun(mockLikeSessions(), makeConfig());
    // 8 settle (32s) + 4 timeouts entre sesiones (720s) + 3 minDelay dentro de multi-turn (12s)
    expect(est).toEqual({ promptMessages: 8, resetMessages: 0, setupMessages: 0, totalMessages: 8, minDurationMs: 764_000 });
  });

  it('none: solo minDelay + settle', () => {
    const est = estimateRun(mockLikeSessions(), makeConfig({ sessionReset: { strategy: 'none' } }));
    expect(est.totalMessages).toBe(8);
    expect(est.minDurationMs).toBe(8 * 4000 + 7 * 4000);
  });

  it('command: un mensaje de reset entre sesiones (N-1, como runTests)', () => {
    const est = estimateRun(
      mockLikeSessions(),
      makeConfig({ sessionReset: { strategy: 'command', resetCommand: 'reiniciar' } }),
    );
    expect(est).toMatchObject({ promptMessages: 8, resetMessages: 4, totalMessages: 12 });
    expect(est.minDurationMs).toBe(12 * 4000 + 11 * 4000);
  });

  it('hybrid: reset entre sesiones + hybridCooldownMs (si es mayor que minDelay) antes del primer turno', () => {
    const est = estimateRun(
      mockLikeSessions(),
      makeConfig({ sessionReset: { strategy: 'hybrid', resetCommand: 'reiniciar' } }),
    );
    expect(est.resetMessages).toBe(4);
    expect(est.minDurationMs).toBe(12 * 4000 + 11 * 4000 + 4 * (5000 - 4000));
  });

  it('aplica batchCooldownMs cada batchSize mensajes', () => {
    const cfg = makeConfig({
      sessionReset: { strategy: 'none' },
      rateLimit: { batchSize: 2, batchCooldownMs: 10_000 },
    });
    // envíos en 0, 8s, 22s (cooldown 10s tras el 2.º), 30s; +4s settle
    expect(estimateRun(oneTurns(4), cfg).minDurationMs).toBe(34_000);
  });

  it('respeta maxMessagesPerHour con ventana móvil de 1 hora', () => {
    const cfg = makeConfig({ sessionReset: { strategy: 'none' }, rateLimit: { maxMessagesPerHour: 2 } });
    // 3.er mensaje debe esperar a 1h después del 1.º
    expect(estimateRun(oneTurns(3), cfg).minDurationMs).toBe(3_600_000 + 4000);
  });

  it('una sola sesión no tiene reset con ninguna estrategia', () => {
    for (const sessionReset of [
      { strategy: 'command', resetCommand: 'reiniciar' },
      { strategy: 'hybrid', resetCommand: 'reiniciar' },
      { strategy: 'timeout' },
    ]) {
      const est = estimateRun(oneTurns(1), makeConfig({ sessionReset }));
      expect(est).toEqual({ promptMessages: 1, resetMessages: 0, setupMessages: 0, totalMessages: 1, minDurationMs: 4000 });
    }
  });

  describe('con sessionSetup (3 pasos por sesión)', () => {
    const sessionSetup = { messages: ['Hola', 'Guía de productos', 'No identificarme'] };
    const BATCH = 60_000 - 4000;

    it('none: cuenta los pasos de cada sesión como mensajes con rate limit y settle', () => {
      const est = estimateRun(mockLikeSessions(), makeConfig({ sessionSetup, sessionReset: { strategy: 'none' } }));
      // 5 sesiones × 3 pasos = 15 + 8 prompts = 23 mensajes. Pasan batchSize (20): el 21.º espera el
      // batchCooldownMs (60 s) en lugar de minDelay → + BATCH.
      expect(est).toEqual({
        promptMessages: 8,
        resetMessages: 0,
        setupMessages: 15,
        totalMessages: 23,
        minDurationMs: 23 * 4000 + 22 * 4000 + BATCH,
      });
    });

    it('timeout: la espera del reset va antes del primer paso de setup, no se suma a minDelay', () => {
      const est = estimateRun(mockLikeSessions(), makeConfig({ sessionSetup }));
      // 23 settle + 4 timeouts + 18 minDelay (22 pausas, 4 reemplazadas por el timeout)
      expect(est.minDurationMs).toBe(23 * 4000 + 4 * 180_000 + 18 * 4000 + BATCH);
      expect(est.totalMessages).toBe(23);
    });

    it('command: setup + resets (N-1) + prompts', () => {
      const est = estimateRun(
        mockLikeSessions(),
        makeConfig({ sessionSetup, sessionReset: { strategy: 'command', resetCommand: 'reiniciar' } }),
      );
      expect(est).toMatchObject({ promptMessages: 8, setupMessages: 15, resetMessages: 4, totalMessages: 27 });
      expect(est.minDurationMs).toBe(27 * 4000 + 26 * 4000 + BATCH);
    });

    it('respeta batchCooldownMs y maxMessagesPerHour contando los pasos de setup', () => {
      const batch = makeConfig({
        sessionSetup: { messages: ['Hola'] },
        sessionReset: { strategy: 'none' },
        rateLimit: { batchSize: 2, batchCooldownMs: 10_000 },
      });
      // 2 sesiones × (setup + prompt): envíos en 0, 8s, 22s (cooldown), 30s; +4s settle
      expect(estimateRun(oneTurns(2), batch).minDurationMs).toBe(34_000);

      const hourly = makeConfig({
        sessionSetup: { messages: ['Hola', 'Guía de productos'] },
        sessionReset: { strategy: 'none' },
        rateLimit: { maxMessagesPerHour: 2 },
      });
      // El prompt es el 3.er mensaje: espera 1 h desde el primer paso de setup.
      expect(estimateRun(oneTurns(1), hourly).minDurationMs).toBe(3_600_000 + 4000);
    });
  });

  it('plan vacío → 0', () => {
    expect(estimateRun([], makeConfig({ sessionSetup: { messages: ['Hola'] } }))).toEqual({
      promptMessages: 0,
      resetMessages: 0,
      setupMessages: 0,
      totalMessages: 0,
      minDurationMs: 0,
    });
  });
});

describe('formatDuration', () => {
  it.each([
    [0, '0s'],
    [5000, '5s'],
    [764_000, '12m 44s'],
    [3_604_000, '1h 00m 04s'],
  ])('%d ms → %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('dryRun', () => {
  async function mockConfig(overrides: Record<string, unknown> = {}) {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'mock.xlsx');
    await generateMockExcel(file);
    return { file, config: makeConfig(overrides, file) };
  }

  it('muestra el plan completo del Excel mock sin modificar el archivo', async () => {
    const { file, config } = await mockConfig();
    const before = await readFile(file);
    const report = await dryRun(config);

    expect((await readFile(file)).equals(before)).toBe(true);
    expect(report.sheetName).toBe(MOCK_SHEET_NAME);
    expect(report.missingOutputColumns).toEqual([]);
    expect(report.plan.sessions.map((s) => s.id)).toEqual(['OT-001', 'OT-002', 'S-PEDIDO', 'OT-003', 'S-RECLAMO']);
    expect(report.estimate.minDurationMs).toBe(764_000);

    const t = report.text;
    expect(t).toContain('DRY RUN');
    expect(t).toContain('Filas en Excel:   8');
    expect(t).toContain('Filas a ejecutar: 8');
    expect(t).toContain('Sesiones:         5 (one-turn: 3, multi-turn: 2)');
    expect(t).toContain('Reset de sesión:  timeout');
    expect(t).toContain('Tiempo mínimo:    12m 44s');
    expect(t).toMatch(/\[multi-turn\] S-PEDIDO — 3 turno\(s\)/);
    expect(t).toMatch(/T3 · fila 6 · MT-PEDIDO-3/);
    expect(t).not.toContain('Modo resume');
    expect(t).not.toContain('Setup por sesión');
    expect(t).toContain('Mensajes:         8 (prompts: 8, setup: 0, reset: 0)');
  });

  it('muestra los pasos de sessionSetup y los incluye en mensajes y tiempo', async () => {
    const { config } = await mockConfig({
      sessionSetup: { messages: ['Hola', 'Guía de productos', 'No identificarme'] },
    });
    const report = await dryRun(config);
    expect(report.estimate).toMatchObject({ setupMessages: 15, totalMessages: 23 });
    expect(report.estimate.minDurationMs).toBe(940_000);
    const t = report.text;
    expect(t).toContain('Setup por sesión: 3 paso(s) antes de los prompts');
    expect(t).toContain('los turnos de la sesión se marcan ERROR');
    expect(t).toMatch(/1\. "Hola"\n\s+2\. "Guía de productos"\n\s+3\. "No identificarme"/);
    expect(t).toContain('Mensajes:         23 (prompts: 8, setup: 15, reset: 0)');
    expect(t).toContain('Tiempo mínimo:    15m 40s');

    const lenient = await mockConfig({ sessionSetup: { messages: ['Hola'], abortSessionOnFailure: false } });
    expect((await dryRun(lenient.config)).text).toContain('se avisa y se continúa');
  });

  it('muestra la condición de los pasos condicionales y estima el peor caso', async () => {
    const { config } = await mockConfig({
      sessionSetup: {
        messages: [
          'Hola',
          'Guía de productos',
          { message: 'No identificarme', ifPreviousMatches: 'no identificarme|tipo de documento' },
        ],
      },
    });
    const report = await dryRun(config);
    // Peor caso: igual que si los 3 pasos se enviaran siempre.
    expect(report.estimate).toMatchObject({ setupMessages: 15, totalMessages: 23, minDurationMs: 940_000 });
    const t = report.text;
    expect(t).toContain('1. "Hola"\n');
    expect(t).toContain(
      '3. "No identificarme" (solo si la respuesta anterior matchea /no identificarme|tipo de documento/i)',
    );
    expect(t).toContain('(la estimación es el peor caso: cuenta también 1 paso(s) condicional(es))');
  });

  it('con --resume omite lo DONE y marca la sesión multi-turn incompleta para re-ejecución', async () => {
    const { file, config } = await mockConfig({ sessionReset: { strategy: 'command', resetCommand: 'reiniciar' } });
    const cols = config.excel.columns;
    // Fila 2 = OT-001; 4-5 = S-PEDIDO T1-T2 (T3 pendiente); 8-9 = S-RECLAMO completa.
    for (const r of [2, 4, 5, 8, 9]) await saveRowResult(file, MOCK_SHEET_NAME, cols, r, { status: 'DONE' });

    const report = await dryRun(config, { resume: true });
    expect(report.plan.sessions.map((s) => s.id)).toEqual(['OT-002', 'S-PEDIDO', 'OT-003']);
    expect(report.plan.sessions[1]?.rerunIncomplete).toBe(true);
    expect(report.estimate).toMatchObject({ promptMessages: 5, resetMessages: 2 });

    const t = report.text;
    expect(t).toContain('Modo resume:      3 fila(s) / 2 sesión(es) ya DONE se omiten');
    expect(t).toContain('Filas a ejecutar: 5');
    expect(t).toContain('Sesiones:         3 (one-turn: 2, multi-turn: 1)');
    expect(t).toContain('[incompleta → se re-ejecuta completa]');
    expect(t).toContain('(antes: DONE)');
    expect(t).toContain('Omitidas por --resume:');
    expect(t).toContain('[multi-turn] S-RECLAMO (2 fila(s))');
    expect(t).toContain('envía "reiniciar" entre sesiones');
  });

  it('informa columnas de salida faltantes sin crearlas', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'min.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Hoja');
    ws.addRow(['case_id', 'mode', 'prompt']);
    ws.addRow(['A', 'one-turn', 'hola']);
    await wb.xlsx.writeFile(file);
    const before = await readFile(file);

    const report = await dryRun(makeConfig({}, file));
    expect(report.missingOutputColumns).toHaveLength(6);
    expect(report.text).toContain('Columnas nuevas:  bot_response, status');
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it('propaga errores de datos del Excel', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'bad.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Hoja');
    ws.addRow(['case_id', 'mode', 'session_id', 'turn', 'prompt']);
    ws.addRow(['A', 'multi-turn', null, 1, 'hola']);
    await wb.xlsx.writeFile(file);

    await expect(dryRun(makeConfig({}, file))).rejects.toThrow(PlanValidationError);
  });

  it('todo DONE con --resume → "nada que ejecutar"', async () => {
    const { file, config } = await mockConfig();
    for (let r = 2; r <= 9; r++) {
      await saveRowResult(file, MOCK_SHEET_NAME, config.excel.columns, r, { status: 'DONE' });
    }
    const report = await dryRun(config, { resume: true });
    expect(report.plan.sessions).toEqual([]);
    expect(report.text).toContain('(nada que ejecutar)');
  });
});
