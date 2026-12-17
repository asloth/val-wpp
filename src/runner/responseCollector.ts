import type { IncomingBotMessage, WhatsAppTransport } from '../transport/types.js';
import { AbortError, type Clock, realClock, throwIfAborted } from './clock.js';

export interface ResponseTimingConfig {
  /** Tiempo máximo hasta el primer mensaje del bot (desde que se envió el prompt). */
  firstResponseTimeoutMs: number;
  /** Silencio tras el último mensaje del bot para dar la respuesta por terminada. */
  settleWindowMs: number;
}

export interface CollectedResponse {
  status: 'DONE' | 'TIMEOUT';
  messages: IncomingBotMessage[];
  /** Textos de todos los mensajes unidos con `MESSAGE_SEPARATOR`. */
  combinedText: string;
  /** ms desde el envío hasta el primer mensaje del bot; null si no respondió. */
  latencyMs: number | null;
}

export const MESSAGE_SEPARATOR = '\n\n---\n\n';

/** Interfaz mínima que usan el runner y el resetter (permite stubs en tests). */
export interface ResponseCollectorLike {
  sendAndCollect(text: string, signal?: AbortSignal): Promise<CollectedResponse>;
}

/**
 * Envía un mensaje y junta todas las respuestas del bot hasta que se calle `settleWindowMs`.
 *
 * - Se suscribe **antes** de enviar, para no perder respuestas instantáneas.
 * - Sin ningún mensaje en `firstResponseTimeoutMs` (contado desde que el envío terminó) → `TIMEOUT`.
 * - Cada mensaje reinicia la ventana `settleWindowMs`; al vencer → `DONE`.
 * - Siempre cancela su timer y se desuscribe al terminar (bien, mal o abortado).
 * - Si `sendMessage` falla, rechaza con ese error; si se aborta, con `AbortError`.
 */
export class ResponseCollector implements ResponseCollectorLike {
  constructor(
    private readonly transport: WhatsAppTransport,
    private readonly timing: ResponseTimingConfig,
    private readonly clock: Clock = realClock,
  ) {}

  async sendAndCollect(text: string, signal?: AbortSignal): Promise<CollectedResponse> {
    throwIfAborted(signal);
    const state: { cancelTimer: (() => void) | null; unsubscribe: () => void; onAbort: () => void } = {
      cancelTimer: null,
      unsubscribe: () => {},
      onAbort: () => {},
    };

    try {
      return await new Promise<CollectedResponse>((resolve, reject) => {
        const messages: IncomingBotMessage[] = [];
        let latencyMs: number | null = null;
        let settled = false;

        const succeed = (r: CollectedResponse) => {
          if (settled) return;
          settled = true;
          resolve(r);
        };
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const arm = (ms: number, onFire: () => void) => {
          state.cancelTimer?.();
          state.cancelTimer = this.clock.setTimer(onFire, ms);
        };

        state.onAbort = () => fail(new AbortError());
        signal?.addEventListener('abort', state.onAbort, { once: true });

        const sentAt = this.clock.now();
        state.unsubscribe = this.transport.onIncomingMessage((msg) => {
          if (settled) return;
          if (latencyMs === null) latencyMs = Math.max(0, Math.round(this.clock.now() - sentAt));
          messages.push(msg);
          arm(this.timing.settleWindowMs, () =>
            succeed({
              status: 'DONE',
              messages: [...messages],
              combinedText: messages.map((m) => m.text).join(MESSAGE_SEPARATOR),
              latencyMs,
            }),
          );
        });

        this.transport.sendMessage(text).then(() => {
          // Si el bot ya respondió mientras se enviaba, la ventana de settle ya está corriendo.
          if (settled || messages.length > 0) return;
          arm(this.timing.firstResponseTimeoutMs, () =>
            succeed({ status: 'TIMEOUT', messages: [], combinedText: '', latencyMs: null }),
          );
        }, fail);
      });
    } finally {
      state.cancelTimer?.();
      state.unsubscribe();
      signal?.removeEventListener('abort', state.onAbort);
    }
  }
}
