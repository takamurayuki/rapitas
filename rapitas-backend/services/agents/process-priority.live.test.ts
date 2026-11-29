/**
 * 共通ランチャーで起動した実プロセスの優先度を確認する。シェル経由は内側のプロセスと
 * 孫の最初の観測、直接起動は起動関数が戻った直後の値を見る。
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { spawnLowPriority, execFileLowPriority, LOW_PRIORITY } from './process-priority';
import {
  awaitSpawnIdentity,
  birthsMatch,
  normExe,
  readTable,
} from '../../../scripts/process-kill/verified-kill.cjs';

const SELF = process.pid;
const WINDOWS = process.platform === 'win32';
let originalPriority = 0;
let previousFlag: string | undefined;

beforeAll(() => {
  previousFlag = process.env.RAPITAS_VERIFY_QUIET;
  delete process.env.RAPITAS_VERIFY_QUIET;
  originalPriority = os.getPriority(SELF);
  if (WINDOWS) os.setPriority(SELF, 0);
});

afterAll(() => {
  if (WINDOWS) os.setPriority(SELF, originalPriority);
  if (previousFlag === undefined) delete process.env.RAPITAS_VERIFY_QUIET;
  else process.env.RAPITAS_VERIFY_QUIET = previousFlag;
});

function probe(expected: number): string {
  return `const os = require('node:os');
    const deadline = Date.now() + 12000;
    const timer = setInterval(() => {
      const childNice = os.getPriority();
      if (childNice !== ${expected} && Date.now() < deadline) return;
      console.log(JSON.stringify({ childNice }));
      clearInterval(timer);
    }, 40);`.replace(/\s+/g, ' ');
}

/** Reports priorities at the very first moment, with no waiting or retry. */
const FIRST_OBSERVATION = `const os = require('node:os');
const { execFileSync } = require('node:child_process');
const childNice = os.getPriority();
const parentNice = os.getPriority(process.ppid);
const grand = 'console.log(require("node:os").getPriority())';
const grandchildNice = Number(execFileSync(process.execPath, ['-e', grand]).toString());
console.log(JSON.stringify({ childNice, parentNice, grandchildNice, parentPid: process.ppid }));`;

interface Observation {
  childNice: number;
  parentNice: number;
  grandchildNice: number;
  parentPid: number;
}

function runSpawn(
  command: string,
  args: string[],
  shell: boolean,
  onSpawn: (pid: number) => void = () => {},
): Promise<Observation> {
  return new Promise((resolve, reject) => {
    const child = spawnLowPriority(
      command,
      args,
      { shell, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      'RAPITAS_VERIFY_QUIET',
      { platform: process.platform },
    );
    onSpawn(child.pid as number);
    let out = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        if (code !== 0) throw new Error(`優先度の観測プロセスが終了 (${code}): ${stderr}`);
        resolve(JSON.parse(out) as Observation);
      } catch (err) {
        reject(err);
      }
    });
  });
}

function expectedChild(parent: number): number {
  return WINDOWS ? LOW_PRIORITY : Math.min(19, parent + LOW_PRIORITY);
}

describe('実プロセスの優先度', () => {
  test('直接起動の子は、起動関数が戻った直後に低優先度になっている', async () => {
    const parent = os.getPriority(SELF);
    const expected = expectedChild(parent);
    let atReturn: number | null = null;
    const observation = await runSpawn(process.execPath, ['-e', probe(expected)], false, (pid) => {
      // POSIX applies nice inside the child, so only Windows is set on return.
      if (WINDOWS) atReturn = os.getPriority(pid);
    });
    console.log('直接起動の観測', { atReturn, ...observation });
    if (WINDOWS) expect(atReturn as number | null).toBe(LOW_PRIORITY);
    expect(observation.childNice).toBe(expected);
    expect(os.getPriority(SELF)).toBe(parent);
  }, 17_000);

  test('シェル経由の内側のプロセスと孫は、最初の観測から低優先度', async () => {
    const parent = os.getPriority(SELF);
    const expected = expectedChild(parent);
    const dir = mkdtempSync(join(os.tmpdir(), 'prio-first-'));
    try {
      const script = join(dir, 'first.js');
      writeFileSync(script, FIRST_OBSERVATION);
      // POSIX のシェルが末尾コマンドを自分自身に置き換えないよう後続処理を残す。
      const suffix = WINDOWS ? '' : '; exit $?';
      let shellPid = 0;
      const observation = await runSpawn(
        `"${process.execPath}" "${script}"${suffix}`,
        [],
        true,
        (pid) => (shellPid = pid),
      );
      // 1 shell layer when the observed parent is the spawned process itself.
      const shellLayers = observation.parentPid === shellPid ? 1 : 2;
      console.log('シェルと孫の最初の観測', { shellLayers, ...observation });
      expect(observation.parentPid).not.toBe(SELF);
      expect(observation.parentNice).toBe(expected);
      expect(observation.childNice).toBe(expected);
      expect(observation.grandchildNice).toBe(expected);
      expect(os.getPriority(SELF)).toBe(parent);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 17_000);

  test('execFile の子も期限内に低優先度へ到達する', async () => {
    const parent = os.getPriority(SELF);
    const expected = expectedChild(parent);
    const res = await execFileLowPriority(
      process.execPath,
      ['-e', probe(expected)],
      { windowsHide: true },
      'RAPITAS_VERIFY_QUIET',
      { platform: process.platform },
    );
    const observation = JSON.parse(res.stdout) as Observation;
    console.log('execFile の観測', observation);
    expect(observation.childNice).toBe(expected);
    expect(os.getPriority(SELF)).toBe(parent);
  }, 17_000);

  // Task 1575 (Q1): the identity read at spawn is the real child's, and the
  // OS reports the same birth (within 1 s) and exe for that PID.
  test.skipIf(!WINDOWS)(
    '起動直後に読んだ身元が実プロセスの起動時刻と exe に一致する',
    async () => {
      const child = spawnLowPriority(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 4000)'],
        { stdio: 'ignore', windowsHide: true },
        'RAPITAS_VERIFY_QUIET',
        { platform: process.platform },
      );
      try {
        const { identity } = await awaitSpawnIdentity(child, 8_000);
        expect(identity?.pid).toBe(child.pid);
        const now = await readTable({ pids: [child.pid as number], timeoutMs: 8_000 });
        const row = now.rows.find((r) => r.pid === child.pid);
        expect(row).toBeDefined();
        expect(birthsMatch(identity!.birth, row!.birth)).toBe(true);
        expect(normExe(identity!.exe)).toBe(normExe(process.execPath));
      } finally {
        child.kill('SIGKILL');
        await new Promise((r) => child.once('exit', r));
      }
    },
    17_000,
  );

  test('優先度フラグの無効時は子の優先度を変えない', async () => {
    const parent = os.getPriority(SELF);
    process.env.RAPITAS_VERIFY_QUIET = 'off';
    try {
      const observation = await runSpawn(process.execPath, ['-e', probe(parent)], false);
      expect(observation.childNice).toBe(parent);
    } finally {
      delete process.env.RAPITAS_VERIFY_QUIET;
    }
  }, 17_000);
});
