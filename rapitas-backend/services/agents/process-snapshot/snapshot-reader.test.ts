/**
 * snapshot-reader.test
 *
 * Task 1578: the shared process listing must be read asynchronously (execFile,
 * never spawnSync) and carry the CPU and memory columns the resource sampler
 * used to get from one `tasklist /v` launch per agent. Its birth expression
 * must stay identical to process-table.cjs, or every identity check fails.
 */
import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as realChildProcess from 'child_process';

type Callback = (err: Error | null, stdout: string, stderr: string) => void;
const calls = { execFile: [] as Array<{ file: string; args: string[] }>, spawnSync: 0 };
let pendingCallback: Callback | null = null;

mock.module('child_process', () => ({
  ...realChildProcess,
  execFile: (file: string, args: string[], _opts: unknown, cb: Callback) => {
    calls.execFile.push({ file, args });
    pendingCallback = cb;
  },
  spawnSync: () => {
    calls.spawnSync += 1;
    return { error: new Error('spawnSync must not be used'), status: null };
  },
}));

const { readResourceSnapshot, parseResourceTable, WINDOWS_BIRTH_EXPR } =
  await import('./snapshot-reader');

describe('readResourceSnapshot', () => {
  test('returns a pending promise via execFile, without spawnSync, and resolves converted rows', async () => {
    let settled = false;
    const result = readResourceSnapshot().then((rows) => {
      settled = true;
      return rows;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(calls.spawnSync).toBe(0);
    expect(calls.execFile.length).toBe(1);
    expect(calls.execFile[0].file).toBe('powershell.exe');
    expect(calls.execFile[0].args.join(' ')).toContain('KernelModeTime');
    expect(calls.execFile[0].args.join(' ')).not.toContain('tasklist');

    pendingCallback!(
      null,
      JSON.stringify({
        rows: [
          {
            pid: 7,
            ppid: 1,
            birth: '6390',
            exe: 'codex.exe',
            cmd: 'codex',
            k: 12_000_000,
            u: 345_678,
            ws: 10_485_760,
          },
        ],
      }),
      '',
    );
    expect(await result).toEqual([
      {
        pid: 7,
        ppid: 1,
        birth: '6390',
        exe: 'codex.exe',
        name: 'codex.exe',
        cmd: 'codex',
        cpuTimeMs: 1235,
        workingSetKb: 10240,
      },
    ]);
  });

  test('a failed PowerShell call rejects instead of resolving to an empty table', async () => {
    const result = readResourceSnapshot();
    pendingCallback!(new Error('timed out'), '', '');
    await expect(result).rejects.toThrow('timed out');
  });
});

describe('parseResourceTable', () => {
  test('converts to integers, and leaves the columns out when CIM gave none', () => {
    const rows = parseResourceTable(
      JSON.stringify({
        rows: [
          { pid: 1, ppid: 0, birth: '', exe: '', cmd: '', k: 1, u: 4, ws: 1500 },
          { pid: 2, ppid: 1, birth: '5', exe: 'x.exe', cmd: 'x', k: null, u: null, ws: null },
        ],
      }),
    );
    expect(rows[0]).toEqual({
      pid: 1,
      ppid: 0,
      birth: '',
      exe: '',
      cmd: '',
      cpuTimeMs: 0,
      workingSetKb: 1,
    });
    expect(Number.isInteger(rows[0].cpuTimeMs)).toBe(true);
    expect(rows[1].cpuTimeMs).toBeUndefined();
    expect(rows[1].workingSetKb).toBeUndefined();
  });

  test('a null row list is an empty table; a broken one throws', () => {
    expect(parseResourceTable('{"rows":null}')).toEqual([]);
    expect(() => parseResourceTable('{"rows":5}')).toThrow();
    expect(() => parseResourceTable('not json')).toThrow();
  });
});

describe('WINDOWS_BIRTH_EXPR', () => {
  test('is the same text process-table.cjs uses, so identities match across both listings', () => {
    const table = readFileSync(
      join(import.meta.dir, '../../../../scripts/process-kill/process-table.cjs'),
      'utf8',
    );
    expect(WINDOWS_BIRTH_EXPR.length).toBeGreaterThan(20);
    expect(table).toContain(WINDOWS_BIRTH_EXPR);
  });
});
