import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_COLUMNS, loadConfig, normalizePhoneNumber, parseConfig } from '../src/config/schema.js';
import { makeTmpDir } from './helpers.js';

const minimal = { botPhoneNumber: '51999999999', excel: { filePath: 'examples/mock-prompts.xlsx' } };

describe('config schema', () => {
  it('aplica todos los defaults con una config mínima', () => {
    const cfg = parseConfig(minimal);
    expect(cfg.excel.columns).toEqual(DEFAULT_COLUMNS);
    expect(cfg.excel.sheetName).toBeUndefined();
    expect(cfg.rateLimit).toEqual({
      minDelayMs: 4000,
      jitterMs: 2000,
      batchSize: 20,
      batchCooldownMs: 60000,
      maxMessagesPerHour: 120,
    });
    expect(cfg.response).toEqual({ firstResponseTimeoutMs: 30000, settleWindowMs: 4000 });
    expect(cfg.sessionReset).toEqual({ strategy: 'timeout', sessionTimeoutMs: 180000, hybridCooldownMs: 5000 });
    expect(cfg.authDir).toBe('./auth_info');
    expect(cfg.sessionSetup).toEqual({ messages: [], abortSessionOnFailure: true });
  });

  it('sessionSetup: valida mensajes, aplica defaults parciales y rechaza valores inválidos', () => {
    const ok = parseConfig({
      ...minimal,
      sessionSetup: { messages: ['  Hola ', 'Guía de productos', 'No identificarme'] },
    });
    expect(ok.sessionSetup).toEqual({
      messages: [{ message: 'Hola' }, { message: 'Guía de productos' }, { message: 'No identificarme' }],
      abortSessionOnFailure: true,
    });
    expect(parseConfig({ ...minimal, sessionSetup: { abortSessionOnFailure: false } }).sessionSetup).toEqual({
      messages: [],
      abortSessionOnFailure: false,
    });
    expect(() => parseConfig({ ...minimal, sessionSetup: { messages: ['Hola', '   '] } })).toThrow(
      /sessionSetup\.messages\[1\]/,
    );
    expect(() => parseConfig({ ...minimal, sessionSetup: { messages: 'Hola' } })).toThrow(ConfigError);
    expect(() => parseConfig({ ...minimal, sessionSetup: { abortSessionOnFailure: 'si' } })).toThrow(
      /abortSessionOnFailure/,
    );
    expect(() => parseConfig({ ...minimal, sessionSetup: { mensajes: ['Hola'] } })).toThrow(ConfigError);
  });

  it('sessionSetup: acepta strings y objetos { message, ifPreviousMatches } mezclados', () => {
    const cfg = parseConfig({
      ...minimal,
      sessionSetup: {
        messages: [
          'Hola',
          { message: ' Guía de productos ' },
          { message: 'No identificarme', ifPreviousMatches: 'no identificarme|tipo de documento' },
        ],
      },
    });
    expect(cfg.sessionSetup.messages).toEqual([
      { message: 'Hola' },
      { message: 'Guía de productos' },
      { message: 'No identificarme', ifPreviousMatches: 'no identificarme|tipo de documento' },
    ]);
  });

  it('sessionSetup: rechaza ifPreviousMatches con regex inválida, vacío, o pasos mal formados', () => {
    const bad = (step: unknown) => () => parseConfig({ ...minimal, sessionSetup: { messages: ['Hola', step] } });
    expect(bad({ message: 'No identificarme', ifPreviousMatches: '(tipo de documento' })).toThrow(
      /no es una expresión regular válida/,
    );
    expect(bad({ message: 'No identificarme', ifPreviousMatches: '(tipo de documento' })).toThrow(
      /sessionSetup\.messages\[1\]/,
    );
    expect(bad({ message: 'No identificarme', ifPreviousMatches: '  ' })).toThrow(ConfigError);
    expect(bad({ ifPreviousMatches: 'x' })).toThrow(ConfigError);
    expect(bad({ message: '' })).toThrow(ConfigError);
    expect(bad({ message: 'x', siAnterior: 'y' })).toThrow(ConfigError);
    expect(bad(42)).toThrow(ConfigError);
  });

  it('respeta overrides parciales de columnas manteniendo los defaults restantes', () => {
    const cfg = parseConfig({ ...minimal, excel: { ...minimal.excel, columns: { prompt: 'Pregunta' } } });
    expect(cfg.excel.columns.prompt).toBe('Pregunta');
    expect(cfg.excel.columns.caseId).toBe('case_id');
  });

  it.each([
    ['+51 999-999-999', '51999999999'],
    ['(51) 999.999.999', '51999999999'],
    ['51999999999', '51999999999'],
  ])('normaliza el teléfono %s', (raw, expected) => {
    expect(normalizePhoneNumber(raw)).toBe(expected);
    expect(parseConfig({ ...minimal, botPhoneNumber: raw }).botPhoneNumber).toBe(expected);
  });

  it.each(['abc', '123', '51 999 999 999 999 99', ''])('rechaza teléfono inválido %j', (phone) => {
    expect(() => parseConfig({ ...minimal, botPhoneNumber: phone })).toThrow(ConfigError);
  });

  it.each(['command', 'hybrid'])('exige resetCommand con strategy %s', (strategy) => {
    expect(() => parseConfig({ ...minimal, sessionReset: { strategy } })).toThrow(/resetCommand/);
    const cfg = parseConfig({ ...minimal, sessionReset: { strategy, resetCommand: 'reiniciar' } });
    expect(cfg.sessionReset.resetCommand).toBe('reiniciar');
  });

  it('rechaza strategy desconocida, números negativos y claves desconocidas', () => {
    expect(() => parseConfig({ ...minimal, sessionReset: { strategy: 'magic' } })).toThrow(ConfigError);
    expect(() => parseConfig({ ...minimal, rateLimit: { minDelayMs: -1 } })).toThrow(ConfigError);
    expect(() => parseConfig({ ...minimal, rateLimit: { batchSize: 0 } })).toThrow(ConfigError);
    expect(() => parseConfig({ ...minimal, rateLimt: {} })).toThrow(ConfigError);
  });

  it('rechaza dos columnas mapeadas al mismo header (case-insensitive)', () => {
    expect(() =>
      parseConfig({ ...minimal, excel: { ...minimal.excel, columns: { prompt: 'Texto', botResponse: ' texto ' } } }),
    ).toThrow(/ya está asignado/);
  });

  it('exige botPhoneNumber y excel.filePath', () => {
    expect(() => parseConfig({ excel: { filePath: 'a.xlsx' } })).toThrow(ConfigError);
    expect(() => parseConfig({ botPhoneNumber: '51999999999', excel: {} })).toThrow(ConfigError);
  });

  it('loadConfig resuelve rutas relativas respecto del archivo de config', async () => {
    const dir = await makeTmpDir();
    await mkdir(path.join(dir, 'cfg'));
    const cfgPath = path.join(dir, 'cfg', 'config.json');
    await writeFile(cfgPath, JSON.stringify(minimal));
    const cfg = await loadConfig(cfgPath);
    expect(cfg.excel.filePath).toBe(path.join(dir, 'cfg', 'examples', 'mock-prompts.xlsx'));
    expect(cfg.authDir).toBe(path.join(dir, 'cfg', 'auth_info'));
  });

  it('loadConfig da errores claros para archivo inexistente o JSON inválido', async () => {
    const dir = await makeTmpDir();
    await expect(loadConfig(path.join(dir, 'nope.json'))).rejects.toThrow(/No se pudo leer/);
    const bad = path.join(dir, 'bad.json');
    await writeFile(bad, '{ not json');
    await expect(loadConfig(bad)).rejects.toThrow(/no es JSON válido/);
  });

  it('config.example.json y config.json del repo son válidos', async () => {
    const root = path.resolve(import.meta.dirname, '..');
    await expect(loadConfig(path.join(root, 'config.example.json'))).resolves.toBeDefined();
    const repo = await loadConfig(path.join(root, 'config.json'));
    expect(repo.sessionSetup).toEqual({
      messages: [
        { message: 'Hola' },
        { message: 'Guía de productos' },
        { message: 'No identificarme', ifPreviousMatches: 'no identificarme|tipo de documento' },
      ],
      abortSessionOnFailure: true,
    });
  });
});
