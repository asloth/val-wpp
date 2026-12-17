import type { AppConfig } from '../config/schema.js';
import { type Clock, realClock } from './clock.js';
import { formatDuration } from './estimate.js';
import type { RateLimiter } from './rateLimiter.js';
import type { CollectedResponse, ResponseCollectorLike } from './responseCollector.js';

export type SessionResetConfig = AppConfig['sessionReset'];

export interface ResetRecord {
  strategy: SessionResetConfig['strategy'];
  /** Tiempo total que tomó el reset (esperas + envío del comando). */
  durationMs: number;
  commandSent: boolean;
  /** Respuesta del bot al comando de reset (null si no se envió comando). */
  response: CollectedResponse | null;
}

export interface SessionResetterDeps {
  rateLimiter: Pick<RateLimiter, 'waitForSlot' | 'markIdle'>;
  collector: ResponseCollectorLike;
  clock?: Clock;
  log?: (line: string) => void;
  /** Cada cuánto informar el tiempo restante durante la espera `timeout` (default 30 s). */
  progressIntervalMs?: number;
}

/**
 * Deja al bot sin contexto entre sesiones:
 * - `none`: nada.
 * - `timeout`: espera `sessionTimeoutMs` de inactividad (informando progreso).
 * - `command`: pide turno al rate limiter, envía `resetCommand` y espera la respuesta. Si el bot no contesta
 *   solo se registra: no es un error de la prueba.
 * - `hybrid`: `command` y luego espera `hybridCooldownMs`.
 *
 * El runner no lo llama después de la última sesión.
 */
export class SessionResetter {
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly progressIntervalMs: number;

  constructor(
    private readonly config: SessionResetConfig,
    private readonly deps: SessionResetterDeps,
  ) {
    this.clock = deps.clock ?? realClock;
    this.log = deps.log ?? (() => {});
    this.progressIntervalMs = deps.progressIntervalMs ?? 30_000;
  }

  async reset(signal?: AbortSignal): Promise<ResetRecord> {
    const start = this.clock.now();
    const { strategy } = this.config;
    let response: CollectedResponse | null = null;

    if (strategy === 'timeout') {
      await this.waitWithProgress(this.config.sessionTimeoutMs, signal);
    } else if (strategy === 'command' || strategy === 'hybrid') {
      response = await this.sendResetCommand(signal);
      if (strategy === 'hybrid' && this.config.hybridCooldownMs > 0) {
        this.log(`  reset: esperando ${formatDuration(this.config.hybridCooldownMs)} tras el comando`);
        await this.clock.sleep(this.config.hybridCooldownMs, signal);
      }
    }

    return { strategy, durationMs: this.clock.now() - start, commandSent: response !== null, response };
  }

  private async sendResetCommand(signal?: AbortSignal): Promise<CollectedResponse> {
    // El schema garantiza resetCommand para command/hybrid.
    const command = this.config.resetCommand!;
    await this.deps.rateLimiter.waitForSlot(signal);
    this.log(`  reset: enviando "${command}"`);
    const response = await this.deps.collector.sendAndCollect(command, signal);
    this.deps.rateLimiter.markIdle();
    if (response.status === 'TIMEOUT') {
      this.log('  reset: el bot no respondió al comando de reset (se continúa igual)');
    } else {
      this.log(`  reset: el bot respondió (${response.messages.length} mensaje(s))`);
    }
    return response;
  }

  private async waitWithProgress(totalMs: number, signal?: AbortSignal): Promise<void> {
    if (totalMs <= 0) return;
    this.log(`  reset: esperando ${formatDuration(totalMs)} de inactividad para que el bot cierre la sesión`);
    let remaining = totalMs;
    while (remaining > 0) {
      const step = Math.min(remaining, this.progressIntervalMs);
      await this.clock.sleep(step, signal);
      remaining -= step;
      if (remaining > 0) this.log(`  reset: faltan ${formatDuration(remaining)}`);
    }
  }
}
