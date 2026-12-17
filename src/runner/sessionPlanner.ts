import type { TestRow } from '../excel/types.js';

export type Mode = 'one-turn' | 'multi-turn';

export interface PlannedTurn {
  rowNumber: number;
  caseId: string;
  turn: number;
  prompt: string;
  /** Estado previo de la fila (si lo tenía). */
  previousStatus: string | null;
}

export interface TestSession {
  /** Para one-turn es el `case_id`; para multi-turn, el `session_id`. */
  id: string;
  mode: Mode;
  turns: PlannedTurn[];
  /**
   * true si es una sesión multi-turn que con `--resume` quedó a medias (algunos turnos DONE y otros no)
   * y por eso se re-ejecuta completa, incluidos los turnos ya DONE, para que el bot tenga el contexto entero.
   */
  rerunIncomplete: boolean;
}

export interface PlanSkipped {
  sessionId: string;
  mode: Mode;
  rows: number;
}

export interface SessionPlan {
  sessions: TestSession[];
  /** Total de filas de datos leídas del Excel. */
  totalRows: number;
  /** Sesiones omitidas por `--resume` (todas sus filas ya DONE). */
  skipped: PlanSkipped[];
  warnings: string[];
}

export interface PlanOptions {
  resume?: boolean;
}

export class PlanValidationError extends Error {
  override name = 'PlanValidationError';
  constructor(public readonly issues: string[]) {
    super(`El Excel tiene ${issues.length} error(es) de datos:\n${issues.map((i) => `  • ${i}`).join('\n')}`);
  }
}

export const DONE_STATUS = 'DONE';
const isDone = (status: string | null): boolean => status?.trim().toUpperCase() === DONE_STATUS;

export function normalizeMode(raw: string): Mode | null {
  const v = raw.trim().toLowerCase();
  return v === 'one-turn' || v === 'multi-turn' ? v : null;
}

/** Acepta números enteros positivos o texto que represente uno (ej. "2"). */
export function parseTurn(raw: TestRow['turn']): number | null {
  if (raw === null) return null;
  const n = typeof raw === 'number' ? raw : /^\s*\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Agrupa las filas en sesiones ordenadas y valida los datos.
 *
 * - Cada fila `one-turn` es una sesión de 1 turno.
 * - Las filas `multi-turn` con el mismo `session_id` forman una sesión, con turnos ordenados por `turn`.
 * - Las sesiones quedan en el orden de aparición de su primera fila en el Excel.
 *
 * Con `resume`:
 * - Se omiten filas one-turn con status DONE.
 * - Se omiten sesiones multi-turn con todos sus turnos DONE.
 * - Una sesión multi-turn incompleta (mezcla de DONE y pendientes) se **re-ejecuta completa**
 *   desde el turno 1: continuar desde el turno pendiente enviaría mensajes sin el contexto previo
 *   (el bot ya habrá reiniciado la sesión), y la respuesta no sería representativa.
 *
 * Lanza `PlanValidationError` con todos los errores encontrados (no solo el primero).
 */
export function planSessions(rows: readonly TestRow[], options: PlanOptions = {}): SessionPlan {
  const issues: string[] = [];
  const warnings: string[] = [];
  const sessions: TestSession[] = [];
  const multi = new Map<string, TestSession>();
  const where = (r: TestRow) => `Fila ${r.rowNumber}${r.caseId ? ` (case_id "${r.caseId}")` : ''}`;

  for (const row of rows) {
    let rowOk = true;
    if (!row.caseId) {
      issues.push(`${where(row)}: falta case_id`);
      rowOk = false;
    }
    if (!row.prompt) {
      issues.push(`${where(row)}: falta prompt`);
      rowOk = false;
    }
    const mode = normalizeMode(row.mode);
    if (!mode) {
      issues.push(
        `${where(row)}: mode inválido ${row.mode ? `"${row.mode}"` : '(vacío)'}; debe ser "one-turn" o "multi-turn"`,
      );
      continue;
    }

    if (mode === 'one-turn') {
      if (rowOk) {
        sessions.push({
          id: row.caseId,
          mode,
          turns: [{ rowNumber: row.rowNumber, caseId: row.caseId, turn: 1, prompt: row.prompt, previousStatus: row.status }],
          rerunIncomplete: false,
        });
      }
      continue;
    }

    if (!row.sessionId) {
      issues.push(`${where(row)}: las filas multi-turn requieren session_id`);
      rowOk = false;
    }
    const turn = parseTurn(row.turn);
    if (turn === null) {
      issues.push(
        `${where(row)}: turn inválido ${row.turn === null ? '(vacío)' : `"${row.turn}"`}; debe ser un entero positivo`,
      );
      rowOk = false;
    }
    if (!row.sessionId || turn === null) continue;

    let session = multi.get(row.sessionId);
    if (!session) {
      session = { id: row.sessionId, mode, turns: [], rerunIncomplete: false };
      multi.set(row.sessionId, session);
      // Se reserva la posición en el orden de aparición aunque la fila tenga otros errores.
      sessions.push(session);
    }
    const dup = session.turns.find((t) => t.turn === turn);
    if (dup) {
      issues.push(
        `${where(row)}: turn ${turn} duplicado en session_id "${row.sessionId}" (ya usado en fila ${dup.rowNumber})`,
      );
      continue;
    }
    if (rowOk) {
      session.turns.push({ rowNumber: row.rowNumber, caseId: row.caseId, turn, prompt: row.prompt, previousStatus: row.status });
    }
  }

  if (issues.length > 0) throw new PlanValidationError(issues);

  for (const session of multi.values()) {
    session.turns.sort((a, b) => a.turn - b.turn);
    const expected = session.turns.map((_, i) => i + 1);
    if (session.turns.some((t, i) => t.turn !== expected[i])) {
      warnings.push(
        `session_id "${session.id}": los turnos (${session.turns.map((t) => t.turn).join(', ')}) no son consecutivos desde 1; se enviarán en ese orden`,
      );
    }
  }

  const skipped: PlanSkipped[] = [];
  let planned = sessions;
  if (options.resume) {
    planned = [];
    for (const s of sessions) {
      const doneCount = s.turns.filter((t) => isDone(t.previousStatus)).length;
      if (doneCount === s.turns.length) {
        skipped.push({ sessionId: s.id, mode: s.mode, rows: s.turns.length });
      } else {
        planned.push({ ...s, rerunIncomplete: s.mode === 'multi-turn' && doneCount > 0 });
      }
    }
  }

  return { sessions: planned, totalRows: rows.length, skipped, warnings };
}
