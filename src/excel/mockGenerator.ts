import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { DEFAULT_COLUMNS } from '../config/schema.js';
import { writeWorkbookAtomic } from './workbook.js';

export const MOCK_SHEET_NAME = 'Pruebas';
export const MOCK_INSTRUCTIONS_SHEET_NAME = 'Instrucciones';
export const DEFAULT_MOCK_PATH = 'examples/mock-prompts.xlsx';

interface MockRow {
  caseId: string;
  mode: 'one-turn' | 'multi-turn';
  sessionId?: string;
  turn?: number;
  prompt: string;
}

/**
 * Datos del Excel mock: 3 casos one-turn y 2 hilos multi-turn (3 y 2 turnos).
 * El orden mezcla tipos a propósito para ver que el planner respeta el orden de aparición.
 */
export const MOCK_ROWS: readonly MockRow[] = [
  { caseId: 'OT-001', mode: 'one-turn', prompt: '¿Cuál es su horario de atención?' },
  { caseId: 'OT-002', mode: 'one-turn', prompt: '¿Dónde están ubicados?' },
  { caseId: 'MT-PEDIDO-1', mode: 'multi-turn', sessionId: 'S-PEDIDO', turn: 1, prompt: 'Hola, quiero hacer un pedido' },
  { caseId: 'MT-PEDIDO-2', mode: 'multi-turn', sessionId: 'S-PEDIDO', turn: 2, prompt: 'Quiero 2 pizzas medianas de pepperoni' },
  {
    caseId: 'MT-PEDIDO-3',
    mode: 'multi-turn',
    sessionId: 'S-PEDIDO',
    turn: 3,
    prompt: 'Confirmo, envíenlo a mi dirección registrada',
  },
  { caseId: 'OT-003', mode: 'one-turn', prompt: '¿Me pueden mostrar el menú de opciones?' },
  {
    caseId: 'MT-RECLAMO-1',
    mode: 'multi-turn',
    sessionId: 'S-RECLAMO',
    turn: 1,
    prompt: 'Tengo un problema con mi último pedido',
  },
  { caseId: 'MT-RECLAMO-2', mode: 'multi-turn', sessionId: 'S-RECLAMO', turn: 2, prompt: 'Llegó incompleto, faltó una bebida' },
];

const HEADERS: ReadonlyArray<{ header: string; width: number }> = [
  { header: DEFAULT_COLUMNS.caseId, width: 16 },
  { header: DEFAULT_COLUMNS.mode, width: 12 },
  { header: DEFAULT_COLUMNS.sessionId, width: 14 },
  { header: DEFAULT_COLUMNS.turn, width: 6 },
  { header: DEFAULT_COLUMNS.prompt, width: 50 },
  { header: DEFAULT_COLUMNS.botResponse, width: 60 },
  { header: DEFAULT_COLUMNS.status, width: 10 },
  { header: DEFAULT_COLUMNS.latencyMs, width: 11 },
  { header: DEFAULT_COLUMNS.messageCount, width: 14 },
  { header: DEFAULT_COLUMNS.timestamp, width: 26 },
  { header: DEFAULT_COLUMNS.errorDetail, width: 40 },
];

const INSTRUCTIONS: readonly string[] = [
  'Cómo usar este archivo con val-wpp',
  '',
  'Hoja "Pruebas": una fila por mensaje a enviar al bot.',
  '• case_id: identificador único del caso.',
  '• mode: "one-turn" (pregunta aislada, sesión propia) o "multi-turn" (parte de una conversación).',
  '• session_id: obligatorio en multi-turn; las filas con el mismo valor forman una conversación.',
  '• turn: orden dentro de la conversación (entero 1..N, sin repetir).',
  '• prompt: texto que se envía al bot.',
  '',
  'Columnas de salida (las llena la herramienta): bot_response, status, latency_ms, message_count, timestamp, error_detail.',
  'status = DONE indica que la fila ya se ejecutó; con --resume se omite.',
  'Si una conversación multi-turn quedó a medias, con --resume se re-ejecuta completa.',
  '',
  'Esta hoja también sirve para verificar que guardar resultados no borra otras hojas.',
];

export async function generateMockExcel(outputPath: string = DEFAULT_MOCK_PATH): Promise<string> {
  const absPath = path.resolve(outputPath);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'val-wpp';
  wb.created = new Date();

  const ws = wb.addWorksheet(MOCK_SHEET_NAME, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = HEADERS.map((h) => ({ header: h.header, width: h.width }));
  ws.getRow(1).font = { bold: true };
  for (const r of MOCK_ROWS) {
    ws.addRow([r.caseId, r.mode, r.sessionId ?? null, r.turn ?? null, r.prompt]);
  }

  const info = wb.addWorksheet(MOCK_INSTRUCTIONS_SHEET_NAME);
  info.getColumn(1).width = 110;
  INSTRUCTIONS.forEach((line, i) => {
    info.getCell(i + 1, 1).value = line;
  });
  info.getCell(1, 1).font = { bold: true, size: 14 };

  await mkdir(path.dirname(absPath), { recursive: true });
  await writeWorkbookAtomic(wb, absPath);
  return absPath;
}
