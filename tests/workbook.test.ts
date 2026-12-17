import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { describe, expect, it, vi } from 'vitest';
import {
  generateMockExcel,
  MOCK_INSTRUCTIONS_SHEET_NAME,
  MOCK_ROWS,
  MOCK_SHEET_NAME,
} from '../src/excel/mockGenerator.js';
import { ExcelError, loadTestRows, saveRowResult, writeWorkbookAtomic } from '../src/excel/workbook.js';
import { makeConfig, makeTmpDir } from './helpers.js';

async function readWb(file: string) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb;
}

async function writeSheet(file: string, rows: unknown[][], extraSheet = true) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Datos');
  rows.forEach((r, i) => {
    ws.getRow(i + 1).values = r as ExcelJS.CellValue[];
  });
  if (extraSheet) wb.addWorksheet('Otra').getCell('A1').value = 'no tocar';
  await wb.xlsx.writeFile(file);
}

describe('generateMockExcel + loadTestRows', () => {
  it('genera el mock y lo lee con números de fila reales', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'sub', 'mock.xlsx');
    await generateMockExcel(file);

    const loaded = await loadTestRows(makeConfig({}, file));
    expect(loaded.sheetName).toBe(MOCK_SHEET_NAME);
    expect(loaded.createdOutputColumns).toEqual([]);
    expect(loaded.rows).toHaveLength(MOCK_ROWS.length);
    expect(loaded.rows.map((r) => r.rowNumber)).toEqual(MOCK_ROWS.map((_, i) => i + 2));
    expect(loaded.rows.filter((r) => r.mode === 'one-turn')).toHaveLength(3);
    const pedido = loaded.rows.filter((r) => r.sessionId === 'S-PEDIDO');
    const reclamo = loaded.rows.filter((r) => r.sessionId === 'S-RECLAMO');
    expect(pedido.map((r) => r.turn)).toEqual([1, 2, 3]);
    expect(reclamo.map((r) => r.turn)).toEqual([1, 2]);
    expect(loaded.rows[0]).toMatchObject({ caseId: 'OT-001', sessionId: null, turn: null, status: null });

    const wb = await readWb(file);
    expect(wb.worksheets.map((w) => w.name)).toEqual([MOCK_SHEET_NAME, MOCK_INSTRUCTIONS_SHEET_NAME]);
  });

  it('encuentra headers case-insensitive y con espacios, ignora filas vacías y lee rich text/fórmulas', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'h.xlsx');
    await writeSheet(file, [
      [' CASE_ID ', 'Mode', 'Prompt', 'Session_Id', 'TURN'],
      ['A', 'one-turn', { richText: [{ text: 'Hola ' }, { text: 'mundo' }] }],
      [],
      ['B', 'multi-turn', 'x', 'S1', { formula: '1+1', result: 2 }],
    ]);
    const loaded = await loadTestRows(makeConfig({}, file), { persist: false });
    expect(loaded.sheetName).toBe('Datos');
    expect(loaded.rows).toEqual([
      { rowNumber: 2, caseId: 'A', mode: 'one-turn', sessionId: null, turn: null, prompt: 'Hola mundo', status: null },
      { rowNumber: 4, caseId: 'B', mode: 'multi-turn', sessionId: 'S1', turn: 2, prompt: 'x', status: null },
    ]);
  });

  it('usa nombres de columna configurados', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'c.xlsx');
    await writeSheet(file, [['ID', 'Tipo', 'Pregunta'], ['A', 'one-turn', 'hola']]);
    const cfg = makeConfig({}, file);
    cfg.excel.columns = { ...cfg.excel.columns, caseId: 'id', mode: 'tipo', prompt: 'pregunta' };
    const loaded = await loadTestRows(cfg, { persist: false });
    expect(loaded.rows[0]).toMatchObject({ caseId: 'A', mode: 'one-turn', prompt: 'hola' });
  });

  it('falla con error claro si falta una columna de entrada obligatoria', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'm.xlsx');
    await writeSheet(file, [['case_id', 'mode'], ['A', 'one-turn']]);
    await expect(loadTestRows(makeConfig({}, file))).rejects.toThrow(/"prompt" \(prompt\)/);
  });

  it('falla con error claro si la hoja configurada no existe', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 's.xlsx');
    await writeSheet(file, [['case_id', 'mode', 'prompt']]);
    const cfg = makeConfig({}, file);
    cfg.excel.sheetName = 'Nope';
    await expect(loadTestRows(cfg)).rejects.toThrow(/"Nope" no existe.*"Datos", "Otra"/);
  });

  it('falla si el archivo no existe', async () => {
    const dir = await makeTmpDir();
    await expect(loadTestRows(makeConfig({}, path.join(dir, 'none.xlsx')))).rejects.toThrow(ExcelError);
  });

  it('crea las columnas de salida faltantes al final y las persiste', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'o.xlsx');
    await writeSheet(file, [['case_id', 'mode', 'prompt', 'status'], ['A', 'one-turn', 'hola', 'DONE']]);
    const loaded = await loadTestRows(makeConfig({}, file));
    expect(loaded.createdOutputColumns).toEqual(['bot_response', 'latency_ms', 'message_count', 'timestamp', 'error_detail']);
    expect(loaded.rows[0]?.status).toBe('DONE');

    const header = (await readWb(file)).getWorksheet('Datos')!.getRow(1).values as unknown[];
    expect(header.slice(1)).toEqual([
      'case_id', 'mode', 'prompt', 'status',
      'bot_response', 'latency_ms', 'message_count', 'timestamp', 'error_detail',
    ]);
    // Segunda carga: ya no falta nada.
    expect((await loadTestRows(makeConfig({}, file))).createdOutputColumns).toEqual([]);
  });

  it('con persist=false no modifica el archivo', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'p.xlsx');
    await writeSheet(file, [['case_id', 'mode', 'prompt'], ['A', 'one-turn', 'hola']]);
    const before = await readFile(file);
    const loaded = await loadTestRows(makeConfig({}, file), { persist: false });
    expect(loaded.createdOutputColumns).toHaveLength(6);
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it('con defaultMode permite omitir la columna mode y descarta filas vacías', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'single.xlsx');
    await writeSheet(file, [
      ['id', 'input'],
      ['tc_0001', 'Pregunta 1'],
      ['', ''],
      ['tc_0002', 'Pregunta 2'],
    ]);
    const cfg = makeConfig({
      excel: {
        filePath: file,
        defaultMode: 'one-turn',
        columns: { caseId: 'id', prompt: 'input' },
      },
    });
    const loaded = await loadTestRows(cfg);
    expect(loaded.rows).toHaveLength(2);
    expect(loaded.rows[0]).toMatchObject({ caseId: 'tc_0001', mode: 'one-turn', prompt: 'Pregunta 1' });
    expect(loaded.rows[1]).toMatchObject({ caseId: 'tc_0002', mode: 'one-turn', prompt: 'Pregunta 2' });

    await saveRowResult(file, 'Datos', cfg.excel.columns, 2, { status: 'DONE', botResponse: 'ok' }, { requireMode: false });
    const reloaded = await loadTestRows(cfg);
    expect(reloaded.rows[0]?.status).toBe('DONE');
  });
});

describe('saveRowResult', () => {
  it('escribe solo las celdas de salida de la fila indicada y preserva otras hojas', async () => {
    const dir = await makeTmpDir();
    const file = await generateMockExcel(path.join(dir, 'mock.xlsx'));
    const cfg = makeConfig({ excel: { filePath: file, sheetName: MOCK_SHEET_NAME } });
    const ts = new Date('2026-12-15T10:00:00.000Z');

    await saveRowResult(file, MOCK_SHEET_NAME, cfg.excel.columns, 4, {
      status: 'DONE',
      botResponse: '¡Hola! ¿Qué deseas pedir?',
      latencyMs: 1234,
      messageCount: 2,
      timestamp: ts,
    });

    const wb = await readWb(file);
    expect(wb.worksheets.map((w) => w.name)).toEqual([MOCK_SHEET_NAME, MOCK_INSTRUCTIONS_SHEET_NAME]);
    expect(wb.getWorksheet(MOCK_INSTRUCTIONS_SHEET_NAME)!.getCell('A1').value).toBe('Cómo usar este archivo con val-wpp');

    const ws = wb.getWorksheet(MOCK_SHEET_NAME)!;
    expect((ws.getRow(4).values as unknown[]).slice(1)).toEqual([
      'MT-PEDIDO-1', 'multi-turn', 'S-PEDIDO', 1, 'Hola, quiero hacer un pedido',
      '¡Hola! ¿Qué deseas pedir?', 'DONE', 1234, 2, ts.toISOString(),
    ]);
    // Las demás filas no cambian.
    const loaded = await loadTestRows(cfg);
    expect(loaded.rows).toHaveLength(MOCK_ROWS.length);
    expect(loaded.rows.filter((r) => r.status !== null).map((r) => r.rowNumber)).toEqual([4]);
    expect(ws.getRow(5).getCell(6).value).toBeNull();
  });

  it('sobrescribe resultados previos y limpia campos omitidos', async () => {
    const dir = await makeTmpDir();
    const file = await generateMockExcel(path.join(dir, 'mock.xlsx'));
    const cols = makeConfig().excel.columns;
    await saveRowResult(file, undefined, cols, 2, { status: 'ERROR', errorDetail: 'timeout', latencyMs: 30000 });
    await saveRowResult(file, undefined, cols, 2, { status: 'DONE', botResponse: 'ok' });
    const values = ((await readWb(file)).worksheets[0]!.getRow(2).values as unknown[]).slice(6);
    expect(values[0]).toBe('ok');
    expect(values[1]).toBe('DONE');
    expect(values[2] ?? null).toBeNull(); // latency_ms limpiado
    expect(typeof values[4]).toBe('string'); // timestamp por defecto
    expect(values[5] ?? null).toBeNull(); // error_detail limpiado
  });

  it('crea columnas de salida si faltan', async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, 'n.xlsx');
    await writeSheet(file, [['case_id', 'mode', 'prompt'], ['A', 'one-turn', 'hola']]);
    await saveRowResult(file, 'Datos', makeConfig().excel.columns, 2, { status: 'DONE', botResponse: 'r' });
    const wb = await readWb(file);
    const ws = wb.getWorksheet('Datos')!;
    expect(ws.getRow(1).getCell(4).value).toBe('bot_response');
    expect(ws.getRow(2).getCell(4).value).toBe('r');
    expect(ws.getRow(2).getCell(5).value).toBe('DONE');
    expect(wb.getWorksheet('Otra')!.getCell('A1').value).toBe('no tocar');
  });

  it('rechaza rowNumber inválido (header o no entero)', async () => {
    const cols = makeConfig().excel.columns;
    await expect(saveRowResult('x.xlsx', undefined, cols, 1, { status: 'DONE' })).rejects.toThrow(/rowNumber/);
    await expect(saveRowResult('x.xlsx', undefined, cols, 2.5, { status: 'DONE' })).rejects.toThrow(/rowNumber/);
  });

  it('no deja archivos temporales tras guardar', async () => {
    const dir = await makeTmpDir();
    const file = await generateMockExcel(path.join(dir, 'mock.xlsx'));
    await saveRowResult(file, undefined, makeConfig().excel.columns, 2, { status: 'DONE' });
    expect(await readdir(dir)).toEqual(['mock.xlsx']);
  });
});

describe('writeWorkbookAtomic', () => {
  it('si la escritura falla a mitad, el archivo original queda intacto y se borra el temporal', async () => {
    const dir = await makeTmpDir();
    const file = await generateMockExcel(path.join(dir, 'mock.xlsx'));
    const before = await readFile(file);

    const wb = await readWb(file);
    wb.worksheets[0]!.getCell('A2').value = 'MODIFICADO';
    vi.spyOn(wb.xlsx, 'writeFile').mockImplementation(async (tmp: string) => {
      await writeFile(tmp, 'PK\x03\x04 escritura truncada');
      throw new Error('disco lleno');
    });

    await expect(writeWorkbookAtomic(wb, file)).rejects.toThrow(/disco lleno/);
    expect((await readFile(file)).equals(before)).toBe(true);
    expect(await readdir(dir)).toEqual(['mock.xlsx']);
    const loaded = await loadTestRows(makeConfig({}, file));
    expect(loaded.rows[0]?.caseId).toBe('OT-001');
  });
});
