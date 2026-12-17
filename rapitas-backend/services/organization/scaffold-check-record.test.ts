/**
 * scaffold-check-record.test
 *
 * Pins the record round trip, the stale-running rule and output sanitising.
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  RUNNING_STALE_MS,
  SCAFFOLD_CHECK_RECORD_PATH,
  readScaffoldCheckRecord,
  sanitizeOutput,
  writeScaffoldCheckRecord,
  type ScaffoldCheckRecord,
} from './scaffold-check-record';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-rec-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const running = (startedAt: number): ScaffoldCheckRecord => ({
  version: 1,
  status: 'running',
  startedAt,
  steps: [],
});

describe('scaffold-check-record', () => {
  test('書いた記録をそのまま読み戻せる', () => {
    const rec: ScaffoldCheckRecord = { ...running(1000), status: 'passed', finishedAt: 2000 };
    writeScaffoldCheckRecord(dir, rec);
    expect(readScaffoldCheckRecord(dir, 3000)).toEqual(rec);
  });

  test('記録が無ければ null', () => {
    expect(readScaffoldCheckRecord(dir)).toBeNull();
  });

  test('壊れた JSON は記録なしとして読まれる', () => {
    const p = path.join(dir, SCAFFOLD_CHECK_RECORD_PATH);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{"version":1,"status"');
    expect(readScaffoldCheckRecord(dir)).toBeNull();
  });

  test('形の違う JSON は記録なしとして読まれる', () => {
    const p = path.join(dir, SCAFFOLD_CHECK_RECORD_PATH);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ version: 1, status: 'passed' }));
    expect(readScaffoldCheckRecord(dir)).toBeNull();
  });

  test('steps の要素や outputTail の型が不正な記録は記録なしとして読まれる', () => {
    const p = path.join(dir, SCAFFOLD_CHECK_RECORD_PATH);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const base = { version: 1, status: 'failed', startedAt: 1 };
    const goodStep = { name: 'lint', command: 'bun run lint', status: 'failed', durationMs: 1 };
    for (const steps of [
      [null],
      [{ ...goodStep, outputTail: 123 }],
      [{ ...goodStep, status: 'x' }],
    ]) {
      fs.writeFileSync(p, JSON.stringify({ ...base, steps }));
      expect(readScaffoldCheckRecord(dir)).toBeNull();
    }
    fs.writeFileSync(p, JSON.stringify({ ...base, steps: [goodStep] }));
    expect(readScaffoldCheckRecord(dir)?.status).toBe('failed');
  });

  test('running の失効は40分ちょうどでは running', () => {
    writeScaffoldCheckRecord(dir, running(1000));
    expect(readScaffoldCheckRecord(dir, 1000 + RUNNING_STALE_MS)?.status).toBe('running');
  });

  test('running が40分を超えたら failed 完了の記録なしとして読まれる', () => {
    writeScaffoldCheckRecord(dir, running(1000));
    const rec = readScaffoldCheckRecord(dir, 1000 + RUNNING_STALE_MS + 1);
    expect(rec?.status).toBe('failed');
    expect(rec?.reason).toBe('完了の記録なし');
  });

  test('出力は末尾2000文字に切られる', () => {
    expect(sanitizeOutput('a b'.repeat(1000)).length).toBe(2000);
    const exact = 'x '.repeat(1000);
    expect(sanitizeOutput(exact)).toBe(exact);
    expect(sanitizeOutput(`${'y '.repeat(2000)}END`).endsWith('END')).toBe(true);
  });

  test('出力の秘密情報はマスクされる', () => {
    const out = sanitizeOutput(`TOKEN=abc123\nAPI_KEY: sk-live\nok ${'a'.repeat(40)}`);
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('sk-live');
    expect(out).not.toContain('a'.repeat(40));
    expect(out).toContain('TOKEN=***');
  });

  test('接続文字列の資格情報はマスクされる', () => {
    const out = sanitizeOutput('connect postgres://admin:hunter2@db.local:5432/app failed');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('postgres://***@db.local');
  });
});
