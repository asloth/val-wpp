import type { AppConfig } from '../config/schema.js';
import type { WhatsAppTransport } from '../transport/types.js';
import { type Clock, realClock } from './clock.js';
import { RateLimiter } from './rateLimiter.js';
import { type CollectedResponse, ResponseCollector } from './responseCollector.js';
import { type ResetRecord, SessionResetter } from './sessionResetter.js';
import { formatStepPattern, runSessionSetup, type SetupResult } from './sessionSetup.js';

export interface ProbeOptions {
  config: AppConfig;
  transport: WhatsAppTransport;
  message: string;
  /** Ejecutar también la estrategia de reset configurada y mostrar la respuesta del bot. */
  reset?: boolean;
  /** Enviar antes los pasos de `sessionSetup` (como al inicio de cada sesión de `run`). */
  setup?: boolean;
  clock?: Clock;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface ProbeResult {
  message: string;
  /** Resultado de los pasos previos (null si no se pidió `setup` o no hay pasos configurados). */
  setup: SetupResult | null;
  /** null si el setup falló con `abortSessionOnFailure` y el mensaje no se envió. */
  response: CollectedResponse | null;
  reset: ResetRecord | null;
}

/**
 * Envía un único mensaje al bot y devuelve todo lo que respondió, para calibrar la configuración
 * (cuántos mensajes manda, si usa listas/botones, cuánto tarda, cómo responde al reset).
 */
export async function runProbe(options: ProbeOptions): Promise<ProbeResult> {
  const { config, transport, message, signal } = options;
  const clock = options.clock ?? realClock;
  const log = options.log ?? (() => {});
  const limiter = new RateLimiter(config.rateLimit, { clock });
  const collector = new ResponseCollector(transport, config.response, clock);

  await transport.connect();
  try {
    let setup: SetupResult | null = null;
    if (options.setup && config.sessionSetup.messages.length > 0) {
      setup = await runSessionSetup(
        config.sessionSetup,
        { rateLimiter: limiter, collector, firstResponseTimeoutMs: config.response.firstResponseTimeoutMs, log },
        signal,
      );
      if (setup.failure && config.sessionSetup.abortSessionOnFailure) {
        return { message, setup, response: null, reset: null };
      }
    }

    await limiter.waitForSlot(signal);
    log(`→ Enviando: "${message}"`);
    const response = await collector.sendAndCollect(message, signal);
    limiter.markIdle();

    let reset: ResetRecord | null = null;
    if (options.reset) {
      log(`Ejecutando reset (estrategia "${config.sessionReset.strategy}")…`);
      const resetter = new SessionResetter(config.sessionReset, { rateLimiter: limiter, collector, clock, log });
      reset = await resetter.reset(signal);
    }
    return { message, setup, response, reset };
  } finally {
    await transport.disconnect().catch(() => {});
  }
}

function formatResponse(r: CollectedResponse): string[] {
  if (r.status === 'TIMEOUT') return ['  (el bot no respondió: TIMEOUT)'];
  const out = [`  Mensajes: ${r.messages.length} · latencia al primero: ${r.latencyMs} ms`];
  r.messages.forEach((m, i) => {
    out.push('', `  [${i + 1}/${r.messages.length}] kind=${m.kind} rawType=${m.rawType ?? '-'}`);
    out.push(...m.text.split('\n').map((l) => `    │ ${l}`));
  });
  return out;
}

export function formatProbeReport(result: ProbeResult, config: AppConfig): string {
  const { firstResponseTimeoutMs, settleWindowMs } = config.response;
  const lines = [
    '=== PROBE ===',
    `Mensaje enviado: "${result.message}"`,
    `Ventanas: primera respuesta ≤ ${firstResponseTimeoutMs} ms · silencio para cerrar ${settleWindowMs} ms`,
  ];

  if (result.setup) {
    const total = config.sessionSetup.messages.length;
    const skipped = result.setup.skippedSteps;
    lines.push(
      '',
      `Setup (${result.setup.steps.length}/${total} paso(s)${skipped > 0 ? `, ${skipped} omitido(s) por condición` : ''}):`,
    );
    for (const st of result.setup.steps) {
      const cond = st.ifPreviousMatches ? ` [si la respuesta previa matchea ${formatStepPattern(st.ifPreviousMatches)}]` : '';
      const status = st.skipped ? `OMITIDO (${st.reason})` : `${st.status}${st.reason ? `: ${st.reason}` : ''}`;
      lines.push('', `  setup [${st.step}/${total}] "${st.message}"${cond} → ${status}`);
      if (st.response && st.response.status === 'DONE') lines.push(...formatResponse(st.response).map((l) => `  ${l}`));
    }
  }

  if (!result.response) {
    const f = result.setup?.failure;
    lines.push(
      '',
      `Mensaje NO enviado: falló el setup en el paso ${f?.step}/${f?.total} ("${f?.message}").`,
      '',
      'Pistas para config.json:',
      '  • Revisa sessionSetup.messages: cada paso debe ser exactamente lo que el bot espera en ese punto del menú.',
      `  • Si el bot tarda en responder un paso, sube response.firstResponseTimeoutMs (${firstResponseTimeoutMs} ms).`,
    );
    return lines.join('\n');
  }

  lines.push('', `Respuesta (${result.response.status}):`, ...formatResponse(result.response));

  if (result.reset) {
    const r = result.reset;
    lines.push('', `Reset (${r.strategy}) — ${Math.round(r.durationMs)} ms:`);
    if (r.response) lines.push(...formatResponse(r.response));
    else lines.push(r.strategy === 'none' ? '  (sin reset)' : '  (sin comando: solo espera de inactividad)');
  }

  const multi = result.response.messages.length > 1;
  const kinds = [...new Set(result.response.messages.map((m) => m.kind))];
  lines.push('', 'Pistas para config.json:');
  if (result.response.status === 'TIMEOUT') {
    lines.push(`  • No hubo respuesta en ${firstResponseTimeoutMs} ms: revisa el número o sube response.firstResponseTimeoutMs.`);
  } else {
    lines.push(
      multi
        ? `  • El bot respondió en ${result.response.messages.length} mensajes: response.settleWindowMs (${settleWindowMs} ms) debe ser mayor que la pausa entre ellos.`
        : '  • Un solo mensaje: si el bot a veces manda más, prueba con un settleWindowMs mayor y repite.',
    );
    if (kinds.some((k) => k !== 'text')) lines.push(`  • Tipos recibidos: ${kinds.join(', ')} (se guardan formateados en bot_response).`);
  }
  return lines.join('\n');
}
