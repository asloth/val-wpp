import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { type AppConfig, parseConfig } from '../src/config/schema.js';
import type { TestRow } from '../src/excel/types.js';

const tmpDirs: string[] = [];

export async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'val-wpp-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length) await rm(tmpDirs.pop()!, { recursive: true, force: true });
});

export function makeConfig(overrides: Record<string, unknown> = {}, filePath = 'x.xlsx'): AppConfig {
  return parseConfig({ botPhoneNumber: '51999999999', excel: { filePath }, ...overrides });
}

let nextRow = 2;
export function row(partial: Partial<TestRow> & Pick<TestRow, 'caseId' | 'mode'>): TestRow {
  return {
    rowNumber: partial.rowNumber ?? nextRow++,
    sessionId: null,
    turn: null,
    prompt: `prompt ${partial.caseId}`,
    status: null,
    ...partial,
  };
}
