import { describe, expect, it } from 'vitest';
import {
  normalizeMode,
  parseTurn,
  PlanValidationError,
  planSessions,
} from '../src/runner/sessionPlanner.js';
import { row } from './helpers.js';

const ids = (plan: ReturnType<typeof planSessions>) => plan.sessions.map((s) => s.id);

function expectIssues(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PlanValidationError);
    return (err as PlanValidationError).issues;
  }
  throw new Error('se esperaba PlanValidationError');
}

describe('normalizeMode / parseTurn', () => {
  it('normaliza mode case-insensitive y con espacios', () => {
    expect(normalizeMode(' One-Turn ')).toBe('one-turn');
    expect(normalizeMode('MULTI-TURN')).toBe('multi-turn');
    expect(normalizeMode('multi')).toBeNull();
    expect(normalizeMode('')).toBeNull();
  });

  it('acepta solo enteros positivos (número o texto)', () => {
    expect(parseTurn(2)).toBe(2);
    expect(parseTurn(' 3 ')).toBe(3);
    expect(parseTurn(null)).toBeNull();
    expect(parseTurn(0)).toBeNull();
    expect(parseTurn(-1)).toBeNull();
    expect(parseTurn(1.5)).toBeNull();
    expect(parseTurn('1.5')).toBeNull();
    expect(parseTurn('dos')).toBeNull();
  });
});

describe('planSessions — agrupación', () => {
  it('cada one-turn es su propia sesión de 1 turno', () => {
    const plan = planSessions([
      row({ caseId: 'A', mode: 'one-turn', rowNumber: 2 }),
      row({ caseId: 'B', mode: 'one-turn', rowNumber: 3 }),
    ]);
    expect(plan.sessions).toHaveLength(2);
    expect(plan.sessions[0]).toMatchObject({ id: 'A', mode: 'one-turn', rerunIncomplete: false });
    expect(plan.sessions[0]?.turns).toEqual([
      { rowNumber: 2, caseId: 'A', turn: 1, prompt: 'prompt A', previousStatus: null },
    ]);
    expect(plan.totalRows).toBe(2);
    expect(plan.skipped).toEqual([]);
    expect(plan.warnings).toEqual([]);
  });

  it('agrupa multi-turn por session_id, ordena por turn y respeta el orden de la primera aparición', () => {
    const plan = planSessions([
      row({ caseId: 'S1-T2', mode: 'multi-turn', sessionId: 'S1', turn: 2, rowNumber: 2 }),
      row({ caseId: 'OT', mode: 'one-turn', rowNumber: 3 }),
      row({ caseId: 'S2-T1', mode: 'multi-turn', sessionId: 'S2', turn: 1, rowNumber: 4 }),
      row({ caseId: 'S1-T1', mode: 'multi-turn', sessionId: 'S1', turn: '1', rowNumber: 5 }),
      row({ caseId: 'S1-T3', mode: 'multi-turn', sessionId: 'S1', turn: 3, rowNumber: 6 }),
      row({ caseId: 'S2-T2', mode: 'multi-turn', sessionId: 'S2', turn: 2, rowNumber: 7 }),
    ]);
    expect(ids(plan)).toEqual(['S1', 'OT', 'S2']);
    expect(plan.sessions[0]?.turns.map((t) => [t.turn, t.rowNumber])).toEqual([
      [1, 5],
      [2, 2],
      [3, 6],
    ]);
    expect(plan.sessions[2]?.turns.map((t) => t.caseId)).toEqual(['S2-T1', 'S2-T2']);
    expect(plan.warnings).toEqual([]);
  });

  it('advierte (sin fallar) si los turnos no son consecutivos desde 1', () => {
    const plan = planSessions([
      row({ caseId: 'a', mode: 'multi-turn', sessionId: 'S', turn: 2 }),
      row({ caseId: 'b', mode: 'multi-turn', sessionId: 'S', turn: 5 }),
    ]);
    expect(plan.sessions[0]?.turns.map((t) => t.turn)).toEqual([2, 5]);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain('"S"');
  });

  it('acepta mode con mayúsculas/espacios', () => {
    const plan = planSessions([row({ caseId: 'A', mode: ' ONE-TURN ' })]);
    expect(plan.sessions[0]?.mode).toBe('one-turn');
  });

  it('plan vacío para un Excel sin filas', () => {
    expect(planSessions([])).toEqual({ sessions: [], totalRows: 0, skipped: [], warnings: [] });
  });
});

describe('planSessions — validación', () => {
  it('rechaza mode inválido o vacío', () => {
    const issues = expectIssues(() =>
      planSessions([
        row({ caseId: 'A', mode: 'two-turn', rowNumber: 2 }),
        row({ caseId: 'B', mode: '', rowNumber: 3 }),
      ]),
    );
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatch(/Fila 2 .*mode inválido "two-turn"/);
    expect(issues[1]).toMatch(/Fila 3 .*mode inválido \(vacío\)/);
  });

  it('rechaza multi-turn sin session_id', () => {
    const issues = expectIssues(() => planSessions([row({ caseId: 'A', mode: 'multi-turn', turn: 1, rowNumber: 4 })]));
    expect(issues).toEqual([expect.stringMatching(/Fila 4 .*requieren session_id/)]);
  });

  it.each([[null], [0], [-2], [1.5], ['abc']])('rechaza turn inválido: %s', (turn) => {
    const issues = expectIssues(() =>
      planSessions([row({ caseId: 'A', mode: 'multi-turn', sessionId: 'S', turn })]),
    );
    expect(issues).toEqual([expect.stringContaining('turn inválido')]);
  });

  it('rechaza turn duplicado dentro de una sesión (y lo permite entre sesiones distintas)', () => {
    const issues = expectIssues(() =>
      planSessions([
        row({ caseId: 'a', mode: 'multi-turn', sessionId: 'S', turn: 1, rowNumber: 2 }),
        row({ caseId: 'b', mode: 'multi-turn', sessionId: 'S', turn: '1', rowNumber: 3 }),
        row({ caseId: 'c', mode: 'multi-turn', sessionId: 'T', turn: 1, rowNumber: 4 }),
      ]),
    );
    expect(issues).toEqual([expect.stringMatching(/Fila 3 .*turn 1 duplicado en session_id "S" \(ya usado en fila 2\)/)]);
  });

  it('rechaza filas sin case_id o sin prompt', () => {
    const issues = expectIssues(() =>
      planSessions([
        row({ caseId: '', mode: 'one-turn', rowNumber: 2 }),
        row({ caseId: 'B', mode: 'one-turn', prompt: '', rowNumber: 3 }),
      ]),
    );
    expect(issues).toEqual([expect.stringMatching(/Fila 2: falta case_id/), expect.stringMatching(/Fila 3 .*falta prompt/)]);
  });

  it('reporta todos los errores juntos, no solo el primero', () => {
    const err = (() => {
      try {
        planSessions([
          row({ caseId: 'A', mode: 'x' }),
          row({ caseId: 'B', mode: 'multi-turn', turn: 1 }),
          row({ caseId: 'C', mode: 'multi-turn', sessionId: 'S', turn: 'z' }),
        ]);
      } catch (e) {
        return e as PlanValidationError;
      }
    })();
    expect(err?.issues).toHaveLength(3);
    expect(err?.message).toContain('3 error(es)');
  });
});

describe('planSessions — resume', () => {
  const rows = () => [
    row({ caseId: 'OT-1', mode: 'one-turn', status: 'DONE', rowNumber: 2 }),
    row({ caseId: 'OT-2', mode: 'one-turn', status: 'ERROR', rowNumber: 3 }),
    row({ caseId: 'A1', mode: 'multi-turn', sessionId: 'A', turn: 1, status: 'DONE', rowNumber: 4 }),
    row({ caseId: 'A2', mode: 'multi-turn', sessionId: 'A', turn: 2, status: ' done ', rowNumber: 5 }),
    row({ caseId: 'B1', mode: 'multi-turn', sessionId: 'B', turn: 1, status: 'DONE', rowNumber: 6 }),
    row({ caseId: 'B2', mode: 'multi-turn', sessionId: 'B', turn: 2, status: 'TIMEOUT', rowNumber: 7 }),
    row({ caseId: 'B3', mode: 'multi-turn', sessionId: 'B', turn: 3, status: null, rowNumber: 8 }),
    row({ caseId: 'OT-3', mode: 'one-turn', status: null, rowNumber: 9 }),
  ];

  it('sin resume ejecuta todo, incluidas las filas DONE', () => {
    const plan = planSessions(rows());
    expect(ids(plan)).toEqual(['OT-1', 'OT-2', 'A', 'B', 'OT-3']);
    expect(plan.skipped).toEqual([]);
    expect(plan.sessions.every((s) => !s.rerunIncomplete)).toBe(true);
  });

  it('omite one-turn DONE y sesiones multi-turn completas (status case-insensitive)', () => {
    const plan = planSessions(rows(), { resume: true });
    expect(ids(plan)).toEqual(['OT-2', 'B', 'OT-3']);
    expect(plan.skipped).toEqual([
      { sessionId: 'OT-1', mode: 'one-turn', rows: 1 },
      { sessionId: 'A', mode: 'multi-turn', rows: 2 },
    ]);
    expect(plan.totalRows).toBe(8);
  });

  it('re-ejecuta completa una sesión multi-turn a medias, incluidos sus turnos DONE', () => {
    const plan = planSessions(rows(), { resume: true });
    const b = plan.sessions.find((s) => s.id === 'B')!;
    expect(b.rerunIncomplete).toBe(true);
    expect(b.turns.map((t) => [t.caseId, t.previousStatus])).toEqual([
      ['B1', 'DONE'],
      ['B2', 'TIMEOUT'],
      ['B3', null],
    ]);
    expect(plan.sessions.filter((s) => s.id !== 'B').every((s) => !s.rerunIncomplete)).toBe(true);
  });

  it('una sesión multi-turn sin ningún turno DONE no se marca como incompleta', () => {
    const plan = planSessions(
      [
        row({ caseId: 'x1', mode: 'multi-turn', sessionId: 'X', turn: 1, status: 'ERROR' }),
        row({ caseId: 'x2', mode: 'multi-turn', sessionId: 'X', turn: 2 }),
      ],
      { resume: true },
    );
    expect(plan.sessions[0]?.rerunIncomplete).toBe(false);
  });

  it('todo DONE → nada que ejecutar', () => {
    const plan = planSessions(
      [row({ caseId: 'a', mode: 'one-turn', status: 'DONE' }), row({ caseId: 'b', mode: 'one-turn', status: 'DONE' })],
      { resume: true },
    );
    expect(plan.sessions).toEqual([]);
    expect(plan.skipped).toHaveLength(2);
  });

  it('resume no evita la validación de datos', () => {
    expect(() =>
      planSessions([row({ caseId: 'a', mode: 'bad', status: 'DONE' })], { resume: true }),
    ).toThrow(PlanValidationError);
  });
});
