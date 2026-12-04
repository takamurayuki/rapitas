/**
 * read-process-cwd.test
 *
 * Parsing and launch conditions run on every OS; the real-process case runs
 * on Windows only and only reads (it ends its own child through the handle).
 */
import { describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readTableSync } from '../../../../../scripts/process-kill/verified-kill.cjs';
import { parseCwdOutput, readProcessCwds } from './read-process-cwd';
import { encodedCwdScript } from './windows-cwd-script';

const BIRTH = '639314000000000000';
const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const onWindows = process.platform === 'win32';

describe('parseCwdOutput', () => {
  test('reads cwd and birth per pid with the unreadable count', () => {
    const raw = JSON.stringify({
      rows: [{ pid: 10, cwd: 'D:\\作業\\', check: 'D:\\作業\\', birth: BIRTH }],
      unreadable: 2,
    });
    const result = parseCwdOutput(raw);
    expect(result.unreadable).toBe(2);
    expect([...result.cwds]).toEqual([[10, { cwd: 'D:\\作業\\', birth: BIRTH }]]);
  });

  test.each(['', 'not json', '{"unreadable":0}'])('broken output %p throws', (raw) => {
    expect(() => parseCwdOutput(raw)).toThrow();
  });

  test('invalid rows are dropped, not trusted', () => {
    const raw = JSON.stringify({
      rows: [
        null,
        { pid: 'x', cwd: 'D:\\a', birth: BIRTH },
        { pid: 11, cwd: '', birth: BIRTH },
        { pid: 12, cwd: 'D:\\a', birth: 'soon' },
        { pid: 13, cwd: 'D:\\a\\', check: 'D:\\a\\', birth: BIRTH },
      ],
    });
    const result = parseCwdOutput(raw);
    expect([...result.cwds.keys()]).toEqual([13]);
    expect(result.unreadable).toBe(0);
  });
});

// A target changing directory while it is read (task 1612 review): a torn
// read pairs one version's length with the other's text. No row may reach the
// sweep, or the sweep of task-1 / task-a would stop a process that is not there.
const TORN: Array<[string, string, string]> = [
  ['task-2 -> task-10, old length', 'D:\\work\\task-1', 'D:\\work\\task-10\\'],
  ['task-2 -> task-10, new length', 'D:\\work\\task-10\u0000', 'D:\\work\\task-10\\'],
  ['task-b -> task-a-other, old length', 'D:\\work\\task-a-', 'D:\\work\\task-a-other\\'],
  ['task-b -> task-a-other, both reads torn alike', 'D:\\work\\task-a', 'D:\\work\\task-a'],
  ['two well-formed reads that disagree', 'D:\\work\\task-1\\', 'D:\\work\\task-10\\'],
];

describe('torn cwd reads', () => {
  test.each(TORN)('%s is dropped', (_label, cwd, check) => {
    const raw = JSON.stringify({ rows: [{ pid: 20, cwd, check, birth: BIRTH }], unreadable: 0 });
    expect(parseCwdOutput(raw).cwds.size).toBe(0);
  });

  test('a read without its second copy is dropped', () => {
    const raw = JSON.stringify({ rows: [{ pid: 20, cwd: 'D:\\work\\task-1\\', birth: BIRTH }] });
    expect(parseCwdOutput(raw).cwds.size).toBe(0);
  });

  test('two matching reads ending in a separator are kept', () => {
    const cwd = 'D:\\work\\task-1\\';
    const raw = JSON.stringify({ rows: [{ pid: 20, cwd, check: cwd, birth: BIRTH }] });
    expect(parseCwdOutput(raw).cwds.get(20)).toEqual({ cwd, birth: BIRTH });
  });
});

describe('readProcessCwds', () => {
  test('no usable pid means no child process', async () => {
    let launched = 0;
    const run = async () => (launched++, '{"rows":[],"unreadable":0}');
    for (const pids of [[], [0, -1, 1.5, Number.NaN, 2 ** 31, Number.MAX_SAFE_INTEGER]]) {
      expect(await readProcessCwds(pids, run)).toEqual({ cwds: new Map(), unreadable: 0 });
    }
    expect(launched).toBe(0);
  });

  test.skipIf(!onWindows)('passes each pid once and propagates a failed launch', async () => {
    const seen: number[][] = [];
    await readProcessCwds([5, 5, 6], async (pids) => {
      seen.push(pids);
      return '{"rows":[],"unreadable":2}';
    });
    expect(seen).toEqual([[5, 6]]);
    const failing = async () => {
      throw new Error('timed out');
    };
    await expect(readProcessCwds([5], failing)).rejects.toThrow('timed out');
  });

  test('the encoded script fits on a Windows command line', () => {
    expect(encodedCwdScript().length).toBeLessThan(30_000);
  });

  test.skipIf(!onWindows)(
    'returns the cwd and birth of a real child started in a given directory',
    async () => {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'rapitas-cwd-作業-')));
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        cwd: dir,
        stdio: 'ignore',
        windowsHide: true,
      });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      try {
        const pid = child.pid!;
        // A pid that cannot exist is counted, not reported.
        const result = await readProcessCwds([pid, 2_000_000_000]);
        const entry = result.cwds.get(pid);
        expect(entry).toBeDefined();
        expect(norm(entry!.cwd)).toBe(norm(dir));
        expect(entry!.birth).toBe(readTableSync({ pids: [pid] }).rows[0].birth);
        expect(result.cwds.size).toBe(1);
        expect(result.unreadable).toBe(1);
      } finally {
        child.kill();
        await exited;
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    },
    60_000,
  );
});
