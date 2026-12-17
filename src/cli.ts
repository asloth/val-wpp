#!/usr/bin/env node
import { access } from 'node:fs/promises';
import { Command, InvalidArgumentError } from 'commander';
import { type AppConfig, ConfigError, loadConfig } from './config/schema.js';
import { DEFAULT_MOCK_PATH, generateMockExcel } from './excel/mockGenerator.js';
import { ExcelError, loadTestRows } from './excel/workbook.js';
import { type Clock, createRealClock, FastForwardClock, realClock } from './runner/clock.js';
import { dryRun } from './runner/dryRun.js';
import { estimateRun, formatDuration } from './runner/estimate.js';
import { formatProbeReport, runProbe } from './runner/probe.js';
import { PlanValidationError, planSessions } from './runner/sessionPlanner.js';
import { formatSummary, runTests } from './runner/testRunner.js';
import { BaileysTransport, WhatsAppSessionError } from './transport/baileysTransport.js';
import { FAST_MOCK_TIMING, MockWhatsAppTransport } from './transport/mockTransport.js';
import type { WhatsAppTransport } from './transport/types.js';

const fileExists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

const positiveNumber = (v: string) => {
  const n = Number(v);
  if (!(n > 0)) throw new InvalidArgumentError('debe ser un número > 0');
  return n;
};

const positiveInt = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError('debe ser un entero > 0');
  return n;
};

const stamp = () => new Date().toISOString().slice(11, 19);
const logLine = (line: string) => console.log(`[${stamp()}] ${line}`);

/** Baileys deja sockets/timers vivos: tras usar el transporte real se cierra el proceso explícitamente. */
let forceExitWhenDone = false;

interface Setup {
  clock: Clock;
  transport: WhatsAppTransport;
  config: AppConfig;
  label: string;
}

/**
 * Transporte simulado:
 * - `fast`: las esperas (rate limit, resets) se saltan y el bot responde en milisegundos.
 * - si no: todo corre `speed` veces más rápido que en la realidad.
 */
function mockSetup(config: AppConfig, fast: boolean, speed: number): Setup {
  const mockReset = {
    resetCommand: config.sessionReset.resetCommand ?? 'reiniciar',
    sessionTimeoutMs: config.sessionReset.sessionTimeoutMs,
  };
  if (fast) {
    const clock = FastForwardClock.overReal();
    return {
      clock,
      transport: new MockWhatsAppTransport({ clock, ...FAST_MOCK_TIMING, ...mockReset }),
      config: {
        ...config,
        response: { firstResponseTimeoutMs: Math.min(config.response.firstResponseTimeoutMs, 2000), settleWindowMs: 40 },
      },
      label: 'Bot simulado · fast-mock (sin esperas; la duración del resumen es simulada)',
    };
  }
  const clock = createRealClock(speed);
  return {
    clock,
    transport: new MockWhatsAppTransport({ clock, ...mockReset }),
    config,
    label: `Bot simulado · mock (${speed}× más rápido)`,
  };
}

function realSetup(config: AppConfig): Setup {
  forceExitWhenDone = true;
  return {
    clock: realClock,
    transport: new BaileysTransport({
      botPhoneNumber: config.botPhoneNumber,
      authDir: config.authDir,
      log: logLine,
      logLevel: process.env.BAILEYS_LOG_LEVEL ?? 'silent',
    }),
    config,
    label: `WhatsApp real · bot +${config.botPhoneNumber} · sesión en ${config.authDir}`,
  };
}

/** Ctrl+C: el primero cancela limpio (guarda lo hecho y desconecta); el segundo sale de inmediato. */
async function withSigint<T>(transport: WhatsAppTransport, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const onSigint = () => {
    if (controller.signal.aborted) {
      console.error('\nSegundo Ctrl+C: saliendo sin esperar.');
      process.exit(130);
    }
    console.error('\nCtrl+C: deteniendo tras guardar lo ya ejecutado… (otra vez para forzar)');
    controller.abort();
    // Si todavía se está conectando (ej. esperando el QR), cortar la espera.
    if (transport instanceof BaileysTransport && transport.state !== 'open') void transport.disconnect();
  };
  process.on('SIGINT', onSigint);
  try {
    return await fn(controller.signal);
  } finally {
    process.off('SIGINT', onSigint);
  }
}

interface RunOptions {
  config: string;
  dryRun: boolean;
  resume: boolean;
  limit?: number;
  mock: boolean;
  fastMock: boolean;
  mockSpeed: number;
}

interface ProbeCliOptions {
  config: string;
  message: string;
  reset: boolean;
  setup: boolean;
  mock: boolean;
}

const program = new Command();

program
  .name('val-wpp')
  .description('Ejecuta baterías de pruebas contra un bot de WhatsApp a partir de un Excel')
  .showHelpAfterError();

program
  .command('init-mock')
  .description('Genera un Excel de ejemplo con casos one-turn y multi-turn')
  .option('-o, --output <path>', 'ruta del Excel a generar', DEFAULT_MOCK_PATH)
  .option('-f, --force', 'sobrescribir si el archivo ya existe', false)
  .action(async (opts: { output: string; force: boolean }) => {
    if (!opts.force && (await fileExists(opts.output))) {
      throw new ExcelError(`"${opts.output}" ya existe (puede tener resultados). Usa --force para sobrescribirlo.`);
    }
    const written = await generateMockExcel(opts.output);
    console.log(`Excel mock generado en ${written}`);
  });

program
  .command('run')
  .description('Ejecuta la batería de pruebas del Excel contra el bot (WhatsApp real, salvo --mock/--dry-run)')
  .requiredOption('-c, --config <path>', 'archivo de configuración JSON')
  .option('--dry-run', 'valida config y Excel y muestra el plan sin enviar mensajes', false)
  .option('--resume', 'omite filas ya en estado DONE', false)
  .option('--limit <n>', 'ejecuta solo las primeras N sesiones del plan', positiveInt)
  .option('--mock', 'usa un bot de WhatsApp simulado (escribe sus respuestas en el Excel)', false)
  .option('--fast-mock', 'como --mock, pero sin esperas: demo instantánea (implica --mock)', false)
  .option('--mock-speed <factor>', 'con --mock, cuántas veces más rápido que el tiempo real', positiveNumber, 10)
  .action(async (opts: RunOptions) => {
    const fileConfig = await loadConfig(opts.config);
    if (opts.dryRun) {
      const report = await dryRun(fileConfig, { resume: opts.resume, ...(opts.limit !== undefined ? { limit: opts.limit } : {}) });
      console.log(report.text);
      return;
    }

    const useMock = opts.mock || opts.fastMock;
    const { clock, transport, config, label } = useMock
      ? mockSetup(fileConfig, opts.fastMock, opts.mockSpeed)
      : realSetup(fileConfig);

    const loaded = await loadTestRows(config);
    if (loaded.createdOutputColumns.length > 0) {
      console.log(`Columnas de salida creadas: ${loaded.createdOutputColumns.join(', ')}`);
    }
    const rawPlan = planSessions(loaded.rows, { resume: opts.resume });
    const plan =
      opts.limit !== undefined
        ? { ...rawPlan, sessions: rawPlan.sessions.slice(0, opts.limit) }
        : rawPlan;
    for (const w of plan.warnings) console.warn(`Advertencia: ${w}`);

    const plannedRows = plan.sessions.reduce((n, s) => n + s.turns.length, 0);
    console.log(label);
    console.log(`Excel: ${config.excel.filePath} (hoja "${loaded.sheetName}")`);
    console.log(
      `${plannedRows} fila(s) en ${plan.sessions.length} sesión(es)` +
        (opts.resume ? ` · ${plan.skipped.length} sesión(es) ya DONE omitidas` : '') +
        ` · reset: ${config.sessionReset.strategy}` +
        (config.sessionSetup.messages.length > 0
          ? ` · setup por sesión: ${config.sessionSetup.messages.map((m) => `"${m.message}"${m.ifPreviousMatches ? '?' : ''}`).join(' → ')}`
          : ''),
    );
    if (!useMock) {
      console.log(`Tiempo mínimo estimado: ${formatDuration(estimateRun(plan.sessions, config).minDurationMs)}`);
    }
    console.log('');

    await withSigint(transport, async (signal) => {
      const summary = await runTests(plan, {
        config,
        sheetName: loaded.sheetName,
        transport,
        clock,
        signal,
        log: logLine,
      });
      console.log(`\n${formatSummary(summary)}`);
      if (summary.aborted) process.exitCode = 130;
    });
  });

program
  .command('probe')
  .description('Envía un mensaje al bot y muestra exactamente qué responde (para calibrar config.json)')
  .requiredOption('-c, --config <path>', 'archivo de configuración JSON')
  .requiredOption('-m, --message <texto>', 'mensaje a enviar')
  .option('--reset', 'ejecuta también la estrategia de reset configurada y muestra la respuesta', false)
  .option('--setup', 'envía antes los pasos de sessionSetup (como al inicio de cada sesión de run)', false)
  .option('--mock', 'prueba contra el bot simulado en lugar de WhatsApp', false)
  .action(async (opts: ProbeCliOptions) => {
    const fileConfig = await loadConfig(opts.config);
    const { clock, transport, config, label } = opts.mock ? mockSetup(fileConfig, true, 1) : realSetup(fileConfig);
    console.log(`${label}\n`);
    await withSigint(transport, async (signal) => {
      const result = await runProbe({ config, transport, message: opts.message, reset: opts.reset, setup: opts.setup, clock, signal, log: logLine });
      console.log(`\n${formatProbeReport(result, config)}`);
    });
  });

program
  .parseAsync(process.argv)
  .catch((err: unknown) => {
    if (
      err instanceof ConfigError ||
      err instanceof ExcelError ||
      err instanceof PlanValidationError ||
      err instanceof WhatsAppSessionError
    ) {
      console.error(`Error: ${err.message}`);
    } else if (err instanceof Error && err.name === 'AbortError') {
      console.error('Cancelado.');
      process.exitCode = 130;
      return;
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  })
  .finally(() => {
    if (forceExitWhenDone) process.exit(process.exitCode ?? 0);
  });
