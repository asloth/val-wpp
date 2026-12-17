import { open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import {
  type AppConfig,
  type ColumnKey,
  type ColumnsConfig,
  normalizeHeader,
  OUTPUT_COLUMNS,
  type OutputColumnKey,
  REQUIRED_INPUT_COLUMNS,
} from '../config/schema.js';
import type { RawTurn, RowResult, TestRow } from './types.js';

export class ExcelError extends Error {
  override name = 'ExcelError';
}

const HEADER_ROW = 1;

/** Mapa columna lógica → índice de columna (1-based) en la hoja. */
export type ColumnIndex = Partial<Record<ColumnKey, number>>;

export interface LoadedRows {
  rows: TestRow[];
  sheetName: string;
  columnIndex: ColumnIndex;
  /** Headers de salida que no existían y fueron agregados (o se agregarían, si `persist=false`). */
  createdOutputColumns: string[];
}

export interface LoadOptions {
  /**
   * Si es true (default) y faltan columnas de salida, se agregan al Excel y se guarda de inmediato.
   * Con false (ej. `--dry-run`) el archivo no se toca: solo se informa qué columnas se crearían.
   */
  persist?: boolean;
}

async function readWorkbook(filePath: string): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.readFile(filePath);
  } catch (err) {
    throw new ExcelError(`No se pudo abrir el Excel "${filePath}": ${(err as Error).message}`);
  }
  return wb;
}

function getSheet(wb: ExcelJS.Workbook, filePath: string, sheetName?: string): ExcelJS.Worksheet {
  if (sheetName) {
    const ws = wb.getWorksheet(sheetName);
    if (!ws) {
      const available = wb.worksheets.map((w) => `"${w.name}"`).join(', ') || '(ninguna)';
      throw new ExcelError(`La hoja "${sheetName}" no existe en "${filePath}". Hojas disponibles: ${available}`);
    }
    return ws;
  }
  const first = wb.worksheets[0];
  if (!first) throw new ExcelError(`El Excel "${filePath}" no tiene hojas`);
  return first;
}

/** Convierte cualquier valor de celda de exceljs (texto, rich text, fórmula, hyperlink, fecha…) a texto plano. */
export function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map((r) => r.text).join('');
    if ('formula' in value || 'sharedFormula' in value) {
      const result = (value as ExcelJS.CellFormulaValue).result;
      return result === undefined ? '' : cellText(result as ExcelJS.CellValue);
    }
    if ('hyperlink' in value) return cellText((value as ExcelJS.CellHyperlinkValue).text as ExcelJS.CellValue);
    if ('error' in value) return String((value as ExcelJS.CellErrorValue).error);
  }
  return String(value);
}

function rawTurn(value: ExcelJS.CellValue): RawTurn {
  if (value !== null && typeof value === 'object' && 'formula' in value) {
    return rawTurn((value as ExcelJS.CellFormulaValue).result as ExcelJS.CellValue);
  }
  if (typeof value === 'number') return value;
  const text = cellText(value).trim();
  return text === '' ? null : text;
}

/**
 * Localiza las columnas por nombre de header (trim + case-insensitive).
 * Lanza error si falta alguna columna de entrada obligatoria. Si `createMissingOutputs` es true,
 * agrega al final de la fila de headers las columnas de salida que falten (solo en memoria).
 */
function resolveColumns(
  ws: ExcelJS.Worksheet,
  columns: ColumnsConfig,
  createMissingOutputs: boolean,
  requireMode = true,
): { index: ColumnIndex; missingOutputs: OutputColumnKey[] } {
  const headerRow = ws.getRow(HEADER_ROW);
  const byHeader = new Map<string, number>();
  let lastCol = 0;
  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const text = normalizeHeader(cellText(cell.value));
    if (text === '') return;
    lastCol = Math.max(lastCol, colNumber);
    if (!byHeader.has(text)) byHeader.set(text, colNumber);
  });

  const index: ColumnIndex = {};
  for (const key of Object.keys(columns) as ColumnKey[]) {
    const col = byHeader.get(normalizeHeader(columns[key]));
    if (col !== undefined) index[key] = col;
  }

  const missingInputs = REQUIRED_INPUT_COLUMNS.filter((k) => (k !== 'mode' || requireMode) && index[k] === undefined);
  if (missingInputs.length > 0) {
    const names = missingInputs.map((k) => `"${columns[k]}" (${k})`).join(', ');
    const found = [...byHeader.keys()].map((h) => `"${h}"`).join(', ') || '(ninguno)';
    throw new ExcelError(
      `Faltan columnas de entrada obligatorias en la hoja "${ws.name}": ${names}. Headers encontrados: ${found}`,
    );
  }

  const missingOutputs = OUTPUT_COLUMNS.filter((k) => index[k] === undefined);
  if (createMissingOutputs) {
    for (const key of missingOutputs) {
      lastCol += 1;
      headerRow.getCell(lastCol).value = columns[key];
      headerRow.getCell(lastCol).font = { bold: true };
      index[key] = lastCol;
    }
    if (missingOutputs.length > 0) headerRow.commit();
  }
  return { index, missingOutputs };
}

/**
 * Guarda el workbook de forma atómica: escribe a un archivo temporal en el mismo directorio,
 * hace fsync y luego `rename` sobre el destino. Si el proceso muere a mitad de la escritura,
 * el Excel original queda intacto (como mucho queda un `.tmp` huérfano).
 */
export async function writeWorkbookAtomic(wb: ExcelJS.Workbook, filePath: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await wb.xlsx.writeFile(tmpPath);
    const fh = await open(tmpPath, 'r+');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw new ExcelError(`No se pudo guardar el Excel "${filePath}": ${(err as Error).message}`);
  }
}

/**
 * Lee las filas de prueba del Excel configurado.
 * - Valida que existan las columnas de entrada obligatorias.
 * - Crea las columnas de salida faltantes (y guarda) salvo `persist: false`.
 * - Ignora filas completamente vacías y conserva el `rowNumber` real de cada fila.
 */
export async function loadTestRows(config: AppConfig, options: LoadOptions = {}): Promise<LoadedRows> {
  const persist = options.persist ?? true;
  const { filePath, sheetName, defaultMode, columns } = config.excel;
  const wb = await readWorkbook(filePath);
  const ws = getSheet(wb, filePath, sheetName);
  const { index, missingOutputs } = resolveColumns(ws, columns, persist, !defaultMode);

  if (persist && missingOutputs.length > 0) {
    await writeWorkbookAtomic(wb, filePath);
  }

  const read = (row: ExcelJS.Row, key: ColumnKey): ExcelJS.CellValue => {
    const col = index[key];
    return col === undefined ? null : row.getCell(col).value;
  };

  const rows: TestRow[] = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber <= HEADER_ROW) return;
    const caseId = cellText(read(row, 'caseId')).trim();
    const rawMode = cellText(read(row, 'mode')).trim();
    const sessionId = cellText(read(row, 'sessionId')).trim();
    const turn = rawTurn(read(row, 'turn'));
    const prompt = cellText(read(row, 'prompt')).trim();
    // Una fila sin ningún dato de entrada se considera vacía (puede tener formato o notas sueltas).
    if (!caseId && !rawMode && !sessionId && turn === null && !prompt) return;
    const mode = rawMode || defaultMode || '';
    const status = cellText(read(row, 'status')).trim();
    rows.push({
      rowNumber,
      caseId,
      mode,
      sessionId: sessionId || null,
      turn,
      prompt,
      status: status || null,
    });
  });

  return {
    rows,
    sheetName: ws.name,
    columnIndex: index,
    createdOutputColumns: missingOutputs.map((k) => columns[k]),
  };
}

/**
 * Escribe el resultado de una fila: solo toca las celdas de salida de `rowNumber`
 * (las demás celdas, filas y hojas quedan intactas) y guarda de forma atómica.
 * Si faltan columnas de salida, las crea.
 */
export async function saveRowResult(
  filePath: string,
  sheetName: string | undefined,
  columns: ColumnsConfig,
  rowNumber: number,
  result: RowResult,
  options: { requireMode?: boolean } = {},
): Promise<void> {
  if (!Number.isInteger(rowNumber) || rowNumber <= HEADER_ROW) {
    throw new ExcelError(`rowNumber inválido: ${rowNumber} (debe ser un entero > ${HEADER_ROW})`);
  }
  const wb = await readWorkbook(filePath);
  const ws = getSheet(wb, filePath, sheetName);
  const { index } = resolveColumns(ws, columns, true, options.requireMode ?? true);

  const timestamp =
    result.timestamp instanceof Date ? result.timestamp.toISOString() : (result.timestamp ?? new Date().toISOString());
  const values: Record<OutputColumnKey, ExcelJS.CellValue> = {
    botResponse: result.botResponse ?? null,
    status: result.status,
    latencyMs: result.latencyMs ?? null,
    messageCount: result.messageCount ?? null,
    timestamp,
    errorDetail: result.errorDetail ?? null,
  };

  const row = ws.getRow(rowNumber);
  for (const key of OUTPUT_COLUMNS) {
    const col = index[key];
    if (col === undefined) throw new ExcelError(`No se encontró la columna de salida "${columns[key]}"`);
    row.getCell(col).value = values[key];
  }
  row.commit();
  await writeWorkbookAtomic(wb, filePath);
}
