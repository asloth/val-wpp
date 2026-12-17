import type { AppConfig } from '../config/schema.js';
import { type Clock, realClock, throwIfAborted } from './clock.js';

export type RateLimitConfig = AppConfig['rateLimit'];

export const HOUR_MS = 3_600_000;

/** Restricción que determinó la espera. */
export type WaitReason = 'minDelay' | 'batchCooldown' | 'hourlyQuota';

export interface WaitRecord {
  /** Número de mensaje que obtuvo el turno (1-based, en toda la ejecución). */
  messageNumber: number;
  /** Cuánto se esperó realmente antes de liberar el turno. */
  waitedMs: number;
  /** Restricción que obligó a esperar; null si no hubo que esperar. */
  reason: WaitReason | null;
  /** Jitter sorteado para este mensaje (0 en el primero). */
  jitterMs: number;
}

export interface RateLimiterDeps {
  clock?: Clock;
  /** Fuente de aleatoriedad en [0, 1) para el jitter. */
  random?: () => number;
}

/**
 * Regula el ritmo de envío (mismas reglas que asume `estimateRun`):
 *
 * - Entre mensajes: al menos `minDelayMs + random(0..jitterMs)` desde la última actividad
 *   (el último envío o, si se llamó `markIdle()`, el fin de la última respuesta del bot). El primero no espera.
 * - Antes del mensaje `batchSize + 1`, `2·batchSize + 1`, …: al menos `batchCooldownMs`
 *   (si es mayor que la pausa normal la reemplaza; no se suman).
 * - Nunca más de `maxMessagesPerHour` envíos en cualquier ventana de 1 hora: si está llena,
 *   espera a que salga el envío más antiguo.
 *
 * Los mensajes de reset (`resetCommand`) también deben pedir turno: cuentan como mensajes.
 */
export class RateLimiter {
  private readonly clock: Clock;
  private readonly random: () => number;
  private sendTimes: number[] = [];
  private sent = 0;
  private lastActivityAt: number | null = null;

  constructor(
    private readonly config: RateLimitConfig,
    deps: RateLimiterDeps = {},
  ) {
    this.clock = deps.clock ?? realClock;
    this.random = deps.random ?? Math.random;
  }

  get messagesSent(): number {
    return this.sent;
  }

  /** Espera hasta que se pueda enviar el siguiente mensaje y lo registra como enviado. */
  async waitForSlot(signal?: AbortSignal): Promise<WaitRecord> {
    throwIfAborted(signal);
    const { minDelayMs, jitterMs: maxJitter, batchSize, batchCooldownMs, maxMessagesPerHour } = this.config;
    const now = this.clock.now();
    let target = now;
    let reason: WaitReason | null = null;
    let jitterMs = 0;

    if (this.sent > 0 && this.lastActivityAt !== null) {
      jitterMs = Math.min(maxJitter, Math.floor(this.random() * (maxJitter + 1)));
      let gap = minDelayMs + jitterMs;
      reason = 'minDelay';
      if (this.sent % batchSize === 0 && batchCooldownMs > gap) {
        gap = batchCooldownMs;
        reason = 'batchCooldown';
      }
      target = this.lastActivityAt + gap;
    }

    this.sendTimes = this.sendTimes.filter((t) => t > now - HOUR_MS);
    if (this.sendTimes.length >= maxMessagesPerHour) {
      const frees = this.sendTimes[this.sendTimes.length - maxMessagesPerHour]! + HOUR_MS;
      if (frees > target) {
        target = frees;
        reason = 'hourlyQuota';
      }
    }

    const waitedMs = Math.max(0, target - now);
    if (waitedMs > 0) await this.clock.sleep(waitedMs, signal);
    throwIfAborted(signal);

    const sentAt = this.clock.now();
    this.sendTimes.push(sentAt);
    this.sent += 1;
    this.lastActivityAt = sentAt;
    return { messageNumber: this.sent, waitedMs, reason: waitedMs > 0 ? reason : null, jitterMs };
  }

  /** Marca el fin de un intercambio (el bot terminó de responder): la pausa siguiente se cuenta desde aquí. */
  markIdle(): void {
    this.lastActivityAt = this.clock.now();
  }
}
