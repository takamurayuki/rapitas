/**
 * restart-snapshot-pids.test
 *
 * 再起動の判定に使う生存 CLI 子プロセスの PID ファイル読み取りを検証する。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLiveCliChildTaskIds } from './restart-snapshot';

describe('reading live cli children', () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-snapshot-pids-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, content: string) => writeFileSync(join(dir, name), content);
  const alive = (pid: number) => pid !== 2;

  test('returns live cli-agent task ids and leaves every file in place', () => {
    write('cli-agent-1.pid', JSON.stringify({ pid: 1, role: 'cli-agent', taskId: 5 }));
    write('cli-agent-2.pid', JSON.stringify({ pid: 2, role: 'cli-agent', taskId: 6 }));
    write('cli-agent-3.pid', JSON.stringify({ pid: 3, role: 'cli-agent' }));
    write('worker-4.pid', JSON.stringify({ pid: 4, role: 'worker' }));
    expect(readLiveCliChildTaskIds(dir, alive).sort()).toEqual([5, null].sort());
    expect(existsSync(join(dir, 'cli-agent-2.pid'))).toBe(true);
  });

  test('a missing directory means no children', () => {
    expect(readLiveCliChildTaskIds(join(dir, 'absent'), alive)).toEqual([]);
  });

  const unattributedDir = mkdtempSync(join(dir, 'unattributed-'));
  test.each([['5'], [''], [{ id: 5 }], [[5]], [false], [0], [-5], [5.5], [2 ** 53], [null]])(
    '生きた子の taskId が %p なら対応不明として扱う',
    (taskId) => {
      const file = join(unattributedDir, 'cli-agent-1.pid');
      writeFileSync(file, JSON.stringify({ pid: 1, role: 'cli-agent', taskId }));
      expect(readLiveCliChildTaskIds(unattributedDir, alive)).toEqual([null]);
      expect(readLiveCliChildTaskIds(unattributedDir, () => false)).toEqual([]);
      expect(existsSync(file)).toBe(true);
    },
  );

  test.each(['{"pid":', '{}', 'null'])('a broken file (%s) throws and stays', (content) => {
    write('cli-agent-9.pid', content);
    expect(() => readLiveCliChildTaskIds(dir, alive)).toThrow();
    expect(existsSync(join(dir, 'cli-agent-9.pid'))).toBe(true);
  });
});
