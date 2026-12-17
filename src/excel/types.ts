/** Valor crudo de la columna `turn`: número si la celda es numérica, string si es texto, null si está vacía. */
export type RawTurn = number | string | null;

/** Fila de prueba tal como se leyó del Excel (sin validar semánticamente; eso lo hace el planner). */
export interface TestRow {
  /** Número de fila real en la hoja (1-based, el header es la fila 1). Se usa para escribir el resultado. */
  rowNumber: number;
  caseId: string;
  /** Valor crudo de `mode` (trimmed). El planner valida que sea `one-turn` o `multi-turn`. */
  mode: string;
  sessionId: string | null;
  turn: RawTurn;
  prompt: string;
  /** Estado previo (columna de salida `status`), usado por `--resume`. */
  status: string | null;
}

export const ROW_STATUSES = ['DONE', 'ERROR', 'TIMEOUT', 'SKIPPED'] as const;
export type RowStatus = (typeof ROW_STATUSES)[number];

/** Resultado a escribir en las columnas de salida de una fila. Los campos omitidos se limpian. */
export interface RowResult {
  status: RowStatus;
  botResponse?: string | null;
  latencyMs?: number | null;
  messageCount?: number | null;
  /** Se escribe como ISO-8601. Si se omite se usa el momento de escritura. */
  timestamp?: Date | string;
  errorDetail?: string | null;
}
