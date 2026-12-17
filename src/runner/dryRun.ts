import type { AppConfig } from '../config/schema.js';
import { loadTestRows } from '../excel/workbook.js';
import { estimateRun, formatDuration, type RunEstimate } from './estimate.js';
import { formatStepPattern } from './sessionSetup.js';
import { planSessions, type SessionPlan } from './sessionPlanner.js';

export interface DryRunReport {
  plan: SessionPlan;
  estimate: RunEstimate;
  sheetName: string;
  /** Columnas de salida que faltan en el Excel y se crearán en la ejecución real. */
  missingOutputColumns: string[];
  text: string;
}

const truncate = (s: string, max = 70) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function describeReset(config: AppConfig): string {
  const r = config.sessionReset;
  switch (r.strategy) {
    case 'command':
      return `command — envía "${r.resetCommand}" entre sesiones`;
    case 'hybrid':
      return `hybrid — envía "${r.resetCommand}" entre sesiones y espera ${formatDuration(r.hybridCooldownMs)}`;
    case 'timeout':
      return `timeout — espera ${formatDuration(r.sessionTimeoutMs)} de inactividad entre sesiones`;
    case 'none':
      return 'none — sin reset entre sesiones';
  }
}

export function formatDryRun(
  config: AppConfig,
  sheetName: string,
  plan: SessionPlan,
  estimate: RunEstimate,
  missingOutputColumns: string[],
  resume: boolean,
): string {
  const oneTurn = plan.sessions.filter((s) => s.mode === 'one-turn').length;
  const multiTurn = plan.sessions.length - oneTurn;
  const plannedRows = plan.sessions.reduce((n, s) => n + s.turns.length, 0);
  const rl = config.rateLimit;
  const lines: string[] = [];

  lines.push('=== DRY RUN — no se enviará ningún mensaje ===', '');
  lines.push(`Excel:            ${config.excel.filePath} (hoja "${sheetName}")`);
  lines.push(`Bot:              +${config.botPhoneNumber}`);
  lines.push(`Filas en Excel:   ${plan.totalRows}`);
  if (resume) {
    const skippedRows = plan.skipped.reduce((n, s) => n + s.rows, 0);
    lines.push(`Modo resume:      ${skippedRows} fila(s) / ${plan.skipped.length} sesión(es) ya DONE se omiten`);
  }
  lines.push(`Filas a ejecutar: ${plannedRows}`);
  lines.push(`Sesiones:         ${plan.sessions.length} (one-turn: ${oneTurn}, multi-turn: ${multiTurn})`);
  lines.push(`Reset de sesión:  ${describeReset(config)}`);
  const setup = config.sessionSetup;
  if (setup.messages.length > 0) {
    const onFail = setup.abortSessionOnFailure
      ? 'si un paso falla, los turnos de la sesión se marcan ERROR sin enviarse'
      : 'si un paso falla, se avisa y se continúa';
    const conditional = setup.messages.filter((m) => m.ifPreviousMatches).length;
    lines.push(`Setup por sesión: ${setup.messages.length} paso(s) antes de los prompts (${onFail}):`);
    setup.messages.forEach((m, i) => {
      const cond = m.ifPreviousMatches
        ? ` (solo si la respuesta anterior matchea ${formatStepPattern(m.ifPreviousMatches)})`
        : '';
      lines.push(`                    ${i + 1}. "${truncate(m.message)}"${cond}`);
    });
    if (conditional > 0) {
      lines.push(
        `                    (la estimación es el peor caso: cuenta también ${conditional} paso(s) condicional(es))`,
      );
    }
  }
  lines.push(
    `Rate limit:       ${formatDuration(rl.minDelayMs)} + jitter ≤${formatDuration(rl.jitterMs)} entre mensajes; ` +
      `cooldown ${formatDuration(rl.batchCooldownMs)} cada ${rl.batchSize}; máx ${rl.maxMessagesPerHour}/hora`,
  );
  lines.push(
    `Mensajes:         ${estimate.totalMessages} (prompts: ${estimate.promptMessages}, setup: ${estimate.setupMessages}, reset: ${estimate.resetMessages})`,
  );
  lines.push(
    `Tiempo mínimo:    ${formatDuration(estimate.minDurationMs)} (asume respuesta instantánea del bot y jitter 0)`,
  );
  if (missingOutputColumns.length > 0) {
    lines.push(`Columnas nuevas:  ${missingOutputColumns.join(', ')} (se crearán al ejecutar)`);
  }

  lines.push('', 'Plan de ejecución:');
  if (plan.sessions.length === 0) {
    lines.push('  (nada que ejecutar)');
  }
  plan.sessions.forEach((s, i) => {
    const note = s.rerunIncomplete ? '  [incompleta → se re-ejecuta completa]' : '';
    lines.push(`  ${String(i + 1).padStart(2)}. [${s.mode}] ${s.id} — ${s.turns.length} turno(s)${note}`);
    for (const t of s.turns) {
      const done = t.previousStatus ? ` (antes: ${t.previousStatus})` : '';
      lines.push(`        T${t.turn} · fila ${t.rowNumber} · ${t.caseId}: "${truncate(t.prompt)}"${done}`);
    }
  });

  if (plan.skipped.length > 0) {
    lines.push('', 'Omitidas por --resume:');
    for (const s of plan.skipped) lines.push(`  - [${s.mode}] ${s.sessionId} (${s.rows} fila(s))`);
  }
  if (plan.warnings.length > 0) {
    lines.push('', 'Advertencias:');
    for (const w of plan.warnings) lines.push(`  ! ${w}`);
  }
  return lines.join('\n');
}

/** Valida Excel y plan sin modificar el archivo ni enviar mensajes. */
export async function dryRun(
  config: AppConfig,
  options: { resume?: boolean; limit?: number } = {},
): Promise<DryRunReport> {
  const resume = options.resume ?? false;
  const loaded = await loadTestRows(config, { persist: false });
  const rawPlan = planSessions(loaded.rows, { resume });
  const plan =
    options.limit !== undefined
      ? { ...rawPlan, sessions: rawPlan.sessions.slice(0, options.limit) }
      : rawPlan;
  const estimate = estimateRun(plan.sessions, config);
  const text = formatDryRun(config, loaded.sheetName, plan, estimate, loaded.createdOutputColumns, resume);
  return { plan, estimate, sheetName: loaded.sheetName, missingOutputColumns: loaded.createdOutputColumns, text };
}
