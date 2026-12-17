import type { AppConfig } from '../config/schema.js';
import type { RowResult, RowStatus } from '../excel/types.js';
import { saveRowResult } from '../excel/workbook.js';
import type { WhatsAppTransport } from '../transport/types.js';
import { AbortError, type Clock, isAbortError, realClock, throwIfAborted } from './clock.js';
import { formatDuration } from './estimate.js';
import { RateLimiter } from './rateLimiter.js';
import { ResponseCollector, type ResponseCollectorLike } from './responseCollector.js';
import { SessionResetter } from './sessionResetter.js';
import { runSessionSetup, setupFailureDetail } from './sessionSetup.js';
import type { PlannedTurn, SessionPlan, TestSession } from './sessionPlanner.js';

export const ABORTED_TURN_DETAIL = 'Aborted: previous turn in multi-turn session failed';

export interface TurnResult {
  rowNumber: number;
  caseId: string;
  sessionId: string;
  turn: number;
  status: RowStatus;
  botResponse: string | null;
  latencyMs: number | null;
  messageCount: number | null;
  errorDetail: string | null;
}

export interface RunSummary {
  /** Filas de datos del Excel. Siempre `done + timeout + error + skipped + notRun`. */
  total: number;
  done: number;
  timeout: number;
  error: number;
  /** Filas omitidas por `--resume` (ya estaban DONE). */
  skipped: number;
  /** Filas planificadas que no llegaron a ejecutarse porque la ejecución se interrumpió. */
  notRun: number;
  /** true si se canceló (SIGINT / AbortSignal) antes de terminar. */
  aborted: boolean;
  sessionsCompleted: number;
  resets: number;
  /** Mensajes de `sessionSetup` enviados (no son filas del Excel). */
  setupMessagesSent: number;
  /** Pasos condicionales de setup omitidos porque la respuesta previa no matcheó `ifPreviousMatches`. */
  setupStepsSkipped: number;
  /** Sesiones cuyo setup tuvo al menos un paso TIMEOUT/ERROR. */
  setupFailures: number;
  durationMs: number;
  results: TurnResult[];
}

export interface TestRunnerOptions {
  config: AppConfig;
  /** Hoja real donde escribir (la que resolvió `loadTestRows`). */
  sheetName: string;
  transport: WhatsAppTransport;
  clock?: Clock;
  /** Aleatoriedad para el jitter del rate limiter. */
  random?: () => number;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Para tests: reemplaza el colector de respuestas. */
  collector?: ResponseCollectorLike;
}

const preview = (s: string, max = 90) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/**
 * Ejecuta el plan de sesiones contra el transporte y guarda cada turno en el Excel apenas termina.
 *
 * - Turnos de una sesión en orden, sin reset entre ellos.
 * - Si un turno multi-turn termina en TIMEOUT/ERROR, los turnos restantes de esa sesión no se envían:
 *   se marcan ERROR con `ABORTED_TURN_DETAIL` (sin el contexto previo la respuesta no sería válida).
 * - Al inicio de cada sesión (tras el reset) envía los pasos de `sessionSetup`, sin escribirlos en el Excel.
 *   Si uno falla y `abortSessionOnFailure` es true, todos los turnos de la sesión se marcan ERROR sin enviarse.
 * - Reset entre sesiones según `sessionReset`, nunca después de la última.
 * - Si `signal` se aborta: deja de enviar, no escribe el turno en curso (queda pendiente para `--resume`),
 *   desconecta el transporte y devuelve un resumen parcial con `aborted: true`.
 */
export async function runTests(plan: SessionPlan, options: TestRunnerOptions): Promise<RunSummary> {
  const { config, transport, signal } = options;
  const clock = options.clock ?? realClock;
  const log = options.log ?? (() => {});
  const limiter = new RateLimiter(config.rateLimit, { clock, ...(options.random ? { random: options.random } : {}) });
  const collector = options.collector ?? new ResponseCollector(transport, config.response, clock);
  const resetter = new SessionResetter(config.sessionReset, { rateLimiter: limiter, collector, clock, log });
  const { filePath, columns } = config.excel;

  const results: TurnResult[] = [];
  const counts = { DONE: 0, TIMEOUT: 0, ERROR: 0, SKIPPED: 0 } satisfies Record<RowStatus, number>;
  let sessionsCompleted = 0;
  let resets = 0;
  let setupMessagesSent = 0;
  let setupFailures = 0;
  let setupStepsSkipped = 0;
  let aborted = false;
  const start = clock.now();

  const record = async (session: TestSession, turn: PlannedTurn, result: RowResult) => {
    await saveRowResult(filePath, options.sheetName, columns, turn.rowNumber, result, {
      requireMode: !config.excel.defaultMode,
    });
    counts[result.status] += 1;
    results.push({
      rowNumber: turn.rowNumber,
      caseId: turn.caseId,
      sessionId: session.id,
      turn: turn.turn,
      status: result.status,
      botResponse: result.botResponse ?? null,
      latencyMs: result.latencyMs ?? null,
      messageCount: result.messageCount ?? null,
      errorDetail: result.errorDetail ?? null,
    });
  };

  const executeTurn = async (turn: PlannedTurn): Promise<RowResult> => {
    await limiter.waitForSlot(signal);
    log(`  → T${turn.turn} ${turn.caseId} (fila ${turn.rowNumber}): "${preview(turn.prompt, 70)}"`);
    try {
      const res = await collector.sendAndCollect(turn.prompt, signal);
      if (res.status === 'TIMEOUT') {
        return {
          status: 'TIMEOUT',
          messageCount: 0,
          errorDetail: `Sin respuesta del bot en ${config.response.firstResponseTimeoutMs} ms`,
        };
      }
      return {
        status: 'DONE',
        botResponse: res.combinedText,
        latencyMs: res.latencyMs,
        messageCount: res.messages.length,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      return { status: 'ERROR', errorDetail: `Error al enviar: ${(err as Error).message ?? String(err)}` };
    } finally {
      limiter.markIdle();
    }
  };

  const logResult = (r: RowResult) => {
    if (r.status === 'DONE') {
      log(`  ← DONE · ${r.latencyMs} ms · ${r.messageCount} mensaje(s): "${preview(r.botResponse ?? '')}"`);
    } else {
      log(`  ← ${r.status}: ${r.errorDetail}`);
    }
  };

  try {
    throwIfAborted(signal);
    try {
      await transport.connect();
    } catch (err) {
      // Ctrl+C mientras se esperaba la conexión (ej. escaneando el QR): es una cancelación, no un error.
      if (signal?.aborted) throw new AbortError();
      throw err;
    }
    const n = plan.sessions.length;
    for (const [i, session] of plan.sessions.entries()) {
      throwIfAborted(signal);
      const rerun = session.rerunIncomplete ? ' (incompleta: se re-ejecuta completa)' : '';
      log(`[${i + 1}/${n}] Sesión ${session.mode} ${session.id} — ${session.turns.length} turno(s)${rerun}`);

      let failedDetail: string | null = null;
      if (config.sessionSetup.messages.length > 0) {
        const setup = await runSessionSetup(
          config.sessionSetup,
          {
            rateLimiter: limiter,
            collector,
            firstResponseTimeoutMs: config.response.firstResponseTimeoutMs,
            log,
          },
          signal,
        );
        setupMessagesSent += setup.messagesSent;
        setupStepsSkipped += setup.skippedSteps;
        if (setup.failure) {
          setupFailures += 1;
          if (config.sessionSetup.abortSessionOnFailure) failedDetail = setupFailureDetail(setup.failure);
        }
      }

      let failedReason = failedDetail ? 'falló el setup de la sesión' : '';
      for (const turn of session.turns) {
        if (failedDetail) {
          const r: RowResult = { status: 'ERROR', errorDetail: failedDetail };
          await record(session, turn, r);
          log(`  ✕ T${turn.turn} ${turn.caseId}: no se envía (${failedReason})`);
          continue;
        }
        throwIfAborted(signal);
        const r = await executeTurn(turn);
        await record(session, turn, r);
        logResult(r);
        if (session.mode === 'multi-turn' && r.status !== 'DONE') {
          failedDetail = ABORTED_TURN_DETAIL;
          failedReason = 'falló un turno anterior de la sesión';
        }
      }
      sessionsCompleted += 1;

      if (i < n - 1 && config.sessionReset.strategy !== 'none') {
        await resetter.reset(signal);
        resets += 1;
      }
    }
  } catch (err) {
    if (!isAbortError(err)) throw err;
    aborted = true;
    log('Ejecución interrumpida: el turno en curso no se guardó y queda pendiente para --resume.');
  } finally {
    try {
      await transport.disconnect();
    } catch (err) {
      log(`Aviso: error al desconectar el transporte: ${(err as Error).message}`);
    }
  }

  const plannedRows = plan.sessions.reduce((sum, s) => sum + s.turns.length, 0);
  const skipped = plan.skipped.reduce((sum, s) => sum + s.rows, 0);
  return {
    total: plan.totalRows,
    done: counts.DONE,
    timeout: counts.TIMEOUT,
    error: counts.ERROR,
    skipped,
    notRun: plannedRows - results.length,
    aborted,
    sessionsCompleted,
    resets,
    setupMessagesSent,
    setupFailures,
    setupStepsSkipped,
    durationMs: clock.now() - start,
    results,
  };
}

export function formatSummary(s: RunSummary): string {
  return [
    s.aborted ? '=== Resumen PARCIAL (ejecución interrumpida) ===' : '=== Resumen ===',
    `Filas:      ${s.total}`,
    `DONE:       ${s.done}`,
    `TIMEOUT:    ${s.timeout}`,
    `ERROR:      ${s.error}`,
    `Omitidas:   ${s.skipped} (ya DONE, --resume)`,
    ...(s.notRun > 0 ? [`Pendientes: ${s.notRun} (no se llegaron a ejecutar)`] : []),
    `Sesiones:   ${s.sessionsCompleted} completadas · ${s.resets} reset(s)`,
    ...(s.setupMessagesSent > 0 || s.setupFailures > 0 || s.setupStepsSkipped > 0
      ? [
          `Setup:      ${s.setupMessagesSent} mensaje(s) previos enviados · ` +
            (s.setupStepsSkipped > 0 ? `${s.setupStepsSkipped} paso(s) condicional(es) omitido(s) · ` : '') +
            `${s.setupFailures} sesión(es) con fallo`,
        ]
      : []),
    `Duración:   ${formatDuration(s.durationMs)}`,
  ].join('\n');
}
