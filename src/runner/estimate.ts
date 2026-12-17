import type { AppConfig } from '../config/schema.js';
import type { TestSession } from './sessionPlanner.js';

export interface RunEstimate {
  /** Mensajes de prueba (prompts del Excel). */
  promptMessages: number;
  /** Mensajes de reset (`resetCommand`) que se enviarán por las estrategias command/hybrid. */
  resetMessages: number;
  /** Mensajes de `sessionSetup` (pasos previos de cada sesión). */
  setupMessages: number;
  totalMessages: number;
  /** Tiempo mínimo estimado de ejecución en ms. */
  minDurationMs: number;
}

const HOUR_MS = 3_600_000;

/**
 * Tiempo mínimo de ejecución del plan, simulando la línea de tiempo con los supuestos más optimistas:
 * el bot responde al instante (cada mensaje cuesta solo `settleWindowMs` de espera de silencio) y el
 * jitter es 0. El tiempo real será mayor.
 *
 * Reglas (las mismas que aplicará el runner real):
 * - Antes de cada mensaje (salvo el primero) se espera al menos `minDelayMs` desde que terminó el anterior.
 * - Cada `batchSize` mensajes se aplica `batchCooldownMs` antes del siguiente.
 * - Nunca más de `maxMessagesPerHour` mensajes en una ventana móvil de 1 hora.
 * - Reset de sesión, solo **entre** sesiones (nunca antes de la primera ni después de la última,
 *   igual que `runTests`; con N sesiones hay N-1 resets):
 *   - `command`: se envía `resetCommand` (cuenta como mensaje).
 *   - `hybrid`: igual que `command`, y además se espera `hybridCooldownMs` antes del primer turno siguiente.
 *   - `timeout`: se espera `sessionTimeoutMs` de inactividad.
 *   - `none`: sin reset.
 * - Setup de sesión: al inicio de cada sesión (tras el reset) se envían los `sessionSetup.messages`, cada uno
 *   como un mensaje más (rate limit + settle). La espera del reset aplica al primer mensaje de la sesión,
 *   sea de setup o prompt. Peor caso: se asume que el setup no falla (si falla con `abortSessionOnFailure`, se
 *   envía menos) y que todos los pasos condicionales (`ifPreviousMatches`) se ejecutan.
 * Cuando aplican varias esperas a la vez se toma la mayor (son tiempo de inactividad, no se suman).
 */
export function estimateRun(sessions: readonly TestSession[], config: AppConfig): RunEstimate {
  const { minDelayMs, batchSize, batchCooldownMs, maxMessagesPerHour } = config.rateLimit;
  const { settleWindowMs } = config.response;
  const { strategy, sessionTimeoutMs, hybridCooldownMs } = config.sessionReset;
  const sendsReset = strategy === 'command' || strategy === 'hybrid';

  const sendTimes: number[] = [];
  let now = 0;
  let promptMessages = 0;
  let resetMessages = 0;
  let setupMessages = 0;
  const setupSteps = config.sessionSetup.messages.length;

  const send = (extraIdleMs: number) => {
    const i = sendTimes.length;
    let idle = extraIdleMs;
    if (i > 0) {
      idle = Math.max(idle, minDelayMs);
      if (i % batchSize === 0) idle = Math.max(idle, batchCooldownMs);
    }
    let t = now + idle;
    if (i >= maxMessagesPerHour) {
      const windowStart = sendTimes[i - maxMessagesPerHour] ?? 0;
      t = Math.max(t, windowStart + HOUR_MS);
    }
    sendTimes.push(t);
    now = t + settleWindowMs;
  };

  sessions.forEach((session, sIdx) => {
    let pendingIdle = 0;
    if (sIdx > 0) {
      if (sendsReset) {
        send(0);
        resetMessages += 1;
        if (strategy === 'hybrid') pendingIdle = hybridCooldownMs;
      } else if (strategy === 'timeout') {
        pendingIdle = sessionTimeoutMs;
      }
    }
    for (let k = 0; k < setupSteps; k++) {
      send(pendingIdle);
      pendingIdle = 0;
      setupMessages += 1;
    }
    for (const _turn of session.turns) {
      send(pendingIdle);
      pendingIdle = 0;
      promptMessages += 1;
    }
  });

  return {
    promptMessages,
    resetMessages,
    setupMessages,
    totalMessages: promptMessages + resetMessages + setupMessages,
    minDurationMs: now,
  };
}

export function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}
