/**
 * Reloj inyectable: todo lo que el runner espera (rate limit, resets, ventanas de respuesta) pasa por aquí,
 * para que los tests y el modo `--fast-mock` puedan avanzar el tiempo sin esperas reales.
 */
export interface Clock {
  /** Milisegundos (epoch o virtuales, según el reloj). */
  now(): number;
  /** Espera `ms`. Rechaza con `AbortError` si `signal` se aborta antes o durante la espera. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Programa `fn` tras `ms`; devuelve la función que lo cancela. */
  setTimer(fn: () => void, ms: number): () => void;
}

export class AbortError extends Error {
  override name = 'AbortError';
  constructor(message = 'Ejecución cancelada') {
    super(message);
  }
}

export const isAbortError = (err: unknown): err is AbortError => err instanceof AbortError;

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AbortError();
}

function timerSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Reloj de pared. Con `speed > 1` todo corre `speed` veces más rápido (un `sleep(4000)` con speed 10
 * dura 400 ms reales) y `now()` avanza en proporción, así las latencias medidas quedan en la escala original.
 */
export function createRealClock(speed = 1): Clock {
  if (!(speed > 0)) throw new RangeError(`speed debe ser > 0 (recibido ${speed})`);
  const realStart = Date.now();
  return {
    now: () => (speed === 1 ? Date.now() : realStart + (Date.now() - realStart) * speed),
    sleep: (ms, signal) => timerSleep(ms / speed, signal),
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, Math.max(0, ms / speed));
      return () => clearTimeout(t);
    },
  };
}

export const realClock: Clock = createRealClock(1);

// Referencia capturada al cargar el módulo: si un test activa timers falsos, sleep() sigue avanzando.
const realSetImmediate = globalThis.setImmediate;

/**
 * Reloj que "salta" las esperas: `sleep(ms)` suma `ms` al tiempo virtual y resuelve en el siguiente tick.
 * `setTimer` usa timers reales (sirve para ventanas cortas de respuesta, que dependen de eventos externos).
 *
 * - `FastForwardClock.virtual()`: tiempo 100% virtual (tests deterministas).
 * - `FastForwardClock.overReal()`: tiempo real + esperas saltadas (`--fast-mock`).
 */
export class FastForwardClock implements Clock {
  /** Tiempo total saltado por `sleep()` y `advance()`. */
  skippedMs = 0;
  /** Historial de esperas pedidas a `sleep()`, en orden. */
  readonly sleeps: number[] = [];

  constructor(private readonly base: () => number = () => 0) {}

  static virtual(): FastForwardClock {
    return new FastForwardClock();
  }

  static overReal(): FastForwardClock {
    return new FastForwardClock(() => Date.now());
  }

  now(): number {
    return this.base() + this.skippedMs;
  }

  /** Avanza el tiempo sin registrar un sleep (simula trabajo que tomó tiempo). */
  advance(ms: number): void {
    this.skippedMs += Math.max(0, ms);
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    this.sleeps.push(ms);
    this.skippedMs += Math.max(0, ms);
    await new Promise<void>((r) => realSetImmediate(r));
    throwIfAborted(signal);
  }

  setTimer(fn: () => void, ms: number): () => void {
    const t = setTimeout(fn, Math.max(0, ms));
    return () => clearTimeout(t);
  }
}
