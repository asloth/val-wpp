import { compileStepPattern, type SessionSetupConfig, type SessionSetupStep } from '../config/schema.js';
import { isAbortError } from './clock.js';
import type { RateLimiter } from './rateLimiter.js';
import type { CollectedResponse, ResponseCollectorLike } from './responseCollector.js';

export type SetupStepStatus = 'DONE' | 'TIMEOUT' | 'ERROR' | 'SKIPPED';

export interface SetupStepResult {
  /** 1-based. */
  step: number;
  message: string;
  /** Patrón de `ifPreviousMatches`, si el paso es condicional. */
  ifPreviousMatches: string | null;
  status: SetupStepStatus;
  /** true si se omitió porque la respuesta previa no matcheó `ifPreviousMatches` (no se envió nada). */
  skipped: boolean;
  /** Respuesta del bot (null si falló el envío o se omitió). */
  response: CollectedResponse | null;
  /** Motivo legible si status !== 'DONE'. */
  reason: string | null;
}

export interface SetupFailure {
  step: number;
  total: number;
  message: string;
  status: 'TIMEOUT' | 'ERROR';
  reason: string;
}

export interface SetupResult {
  steps: SetupStepResult[];
  /** Mensajes que llegaron a enviarse (DONE o TIMEOUT; un ERROR de envío no cuenta). */
  messagesSent: number;
  /** Pasos condicionales omitidos (no cuentan como enviados ni como fallos). */
  skippedSteps: number;
  /** Primer paso fallido (null si todos terminaron DONE). */
  failure: SetupFailure | null;
  /** true si se dejaron de enviar pasos por `abortSessionOnFailure`. */
  stoppedEarly: boolean;
}

export interface SessionSetupDeps {
  rateLimiter: Pick<RateLimiter, 'waitForSlot' | 'markIdle'>;
  collector: ResponseCollectorLike;
  firstResponseTimeoutMs: number;
  log?: (line: string) => void;
}

const preview = (s: string, max = 90) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** Representación legible del patrón, ej. `/no identificarme|tipo de documento/i`. */
export const formatStepPattern = (pattern: string): string => `/${pattern}/i`;

/** Texto para `errorDetail` de los turnos de una sesión cuyo setup falló. */
export function setupFailureDetail(f: SetupFailure): string {
  return `Aborted: session setup step ${f.step}/${f.total} ("${f.message}") failed: ${f.reason}`;
}

/**
 * Ejecuta los pasos previos de una sesión (`sessionSetup.messages`) en orden: cada uno pide turno al rate
 * limiter, se envía y espera la respuesta completa del bot (para que haya avanzado de estado antes del
 * siguiente paso).
 *
 * - Un paso con `ifPreviousMatches` solo se envía si la respuesta del bot al último paso **ejecutado** de este
 *   setup matchea el patrón (case-insensitive). Si no matchea, o no hay respuesta previa (es el primer paso, o el
 *   anterior terminó TIMEOUT/ERROR sin texto), se omite sin pedir turno al rate limiter ni enviar nada. Un paso
 *   omitido no cambia la "respuesta previa" para los siguientes.
 * - Si un paso termina TIMEOUT/ERROR y `abortSessionOnFailure` es true, no se envían los pasos restantes.
 *   Con `false` se registra el aviso y se siguen enviando los demás pasos.
 * - Un `AbortError` (Ctrl+C) se propaga tal cual.
 */
export async function runSessionSetup(
  config: SessionSetupConfig,
  deps: SessionSetupDeps,
  signal?: AbortSignal,
): Promise<SetupResult> {
  const log = deps.log ?? (() => {});
  const total = config.messages.length;
  const steps: SetupStepResult[] = [];
  let messagesSent = 0;
  let skippedSteps = 0;
  /** Texto de la respuesta al último paso ejecutado (null = no hay respuesta utilizable). */
  let lastResponseText: string | null = null;
  let failure: SetupFailure | null = null;
  let stoppedEarly = false;

  for (const [i, setupStep] of config.messages.entries()) {
    const step = i + 1;
    const { message } = setupStep;
    const pattern = setupStep.ifPreviousMatches ?? null;

    if (pattern !== null && !matchesPrevious(setupStep, lastResponseText)) {
      skippedSteps += 1;
      const why = lastResponseText === null ? 'no hay respuesta previa' : 'respuesta previa no matchea';
      steps.push({
        step,
        message,
        ifPreviousMatches: pattern,
        status: 'SKIPPED',
        skipped: true,
        response: null,
        reason: `${why} ${formatStepPattern(pattern)}`,
      });
      log(`  setup [${step}/${total}] ↷ omitido ("${message}" — ${why} ${formatStepPattern(pattern)})`);
      continue;
    }

    await deps.rateLimiter.waitForSlot(signal);
    log(`  setup [${step}/${total}] → "${message}"`);
    let result: SetupStepResult;
    try {
      const response = await deps.collector.sendAndCollect(message, signal);
      messagesSent += 1;
      result =
        response.status === 'TIMEOUT'
          ? {
              step,
              message,
              ifPreviousMatches: pattern,
              status: 'TIMEOUT',
              skipped: false,
              response,
              reason: `sin respuesta del bot en ${deps.firstResponseTimeoutMs} ms`,
            }
          : { step, message, ifPreviousMatches: pattern, status: 'DONE', skipped: false, response, reason: null };
    } catch (err) {
      if (isAbortError(err)) throw err;
      result = {
        step,
        message,
        ifPreviousMatches: pattern,
        status: 'ERROR',
        skipped: false,
        response: null,
        reason: `error al enviar: ${(err as Error).message ?? String(err)}`,
      };
    } finally {
      deps.rateLimiter.markIdle();
    }
    steps.push(result);
    lastResponseText = result.status === 'DONE' ? result.response!.combinedText : null;

    if (result.status === 'DONE') {
      const r = result.response!;
      log(`  setup [${step}/${total}] ← DONE · ${r.messages.length} mensaje(s): "${preview(r.combinedText, 70)}"`);
      continue;
    }
    log(`  setup [${step}/${total}] ← ${result.status}: ${result.reason}`);
    if (!failure) failure = { step, total, message, status: result.status as 'TIMEOUT' | 'ERROR', reason: result.reason! };
    if (config.abortSessionOnFailure) {
      stoppedEarly = true;
      break;
    }
    log('  setup: aviso — se continúa igual (abortSessionOnFailure: false)');
  }

  return { steps, messagesSent, skippedSteps, failure, stoppedEarly };
}

/** true si el paso no es condicional, o si `previousText` matchea su `ifPreviousMatches` (case-insensitive). */
export function matchesPrevious(step: SessionSetupStep, previousText: string | null): boolean {
  if (!step.ifPreviousMatches) return true;
  if (previousText === null) return false;
  return compileStepPattern(step.ifPreviousMatches).test(previousText);
}
