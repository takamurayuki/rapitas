/**
 * persistent-reader.live.test
 *
 * Task 1682: on a real Windows machine, the persistent reader returns the same
 * rows as the one-shot PowerShell reads (pid, ppid, birth, exe, cmd, CPU time,
 * memory, port listeners), and it exits by itself when stdin closes or its
 * owner exits. Children started here end by themselves (60 s, 1.5 s).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, execFile, type ChildProcess } from 'child_process';
import { createServer, type AddressInfo } from 'net';
import * as reader from '../../../../scripts/process-kill/table/persistent-reader.cjs';
import { readTable } from '../../../../scripts/process-kill/verified-kill.cjs';
import { readResourceSnapshot, type ResourceSnapshotEntry } from './snapshot-reader';
import { readProcessSnapshot } from '../../system/rapitas-process-cpu';

const parse = require('../../../../scripts/process-kill/table/parse.cjs') as {
  windowsTableScript: (pids: number[], withPort: boolean, port?: number) => string;
  parseWindowsTable: (raw: string) => { portOwners: number[]; portOwnersKnown: boolean };
};

const WIN = process.platform === 'win32';
const IDENTITY = ['pid', 'ppid', 'birth', 'exe', 'cmd'] as const;
let target: ChildProcess;

/** Read the table the old way: one powershell.exe. */
function oneShotTable(pids: number[], port: number) {
  return new Promise<{ portOwners: number[]; portOwnersKnown: boolean }>((resolve, reject) => {
    const script = parse.windowsTableScript(pids, true, port);
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 20_000 },
      (err, stdout) => (err ? reject(err) : resolve(parse.parseWindowsTable(stdout))),
    );
  });
}

/** Read the table through the reader; fails instead of falling back. */
async function readerTable(pids: number[], port: number) {
  const out = await reader.readWithReader(
    { kind: 'table', pids, withPort: true, port },
    () => Promise.reject(new Error('reader did not answer')),
    20_000,
  );
  expect(out.via).toBe('reader');
  return parse.parseWindowsTable(out.body);
}

const keysOf = (rows: ResourceSnapshotEntry[]) =>
  [...new Set(rows.flatMap((r) => Object.keys(r)))].sort();

describe.skipIf(!WIN)('persistent reader on a real machine', () => {
  beforeAll(async () => {
    reader.resetPersistentReader();
    // NOTE: The target must outlive every test in this file. On a loaded host the earlier reads take
    // over 25 s, so the old 20 s lifetime ended it before the cpu test and its row was missing (task 1912).
    target = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'テスト引数'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((r) => setTimeout(r, 1000));
  });
  afterAll(() => reader.resetPersistentReader());

  test('table: the reader and the one-shot read agree on pid, ppid, birth, exe and cmd', async () => {
    reader.setPersistentReaderEnabled(false);
    const old = await readTable({ pids: [target.pid!], timeoutMs: 20_000 });
    reader.setPersistentReaderEnabled(true);
    const now = await readTable({ pids: [target.pid!], timeoutMs: 20_000 });
    expect(old.rows.length).toBe(1);
    expect(now.rows).toEqual(old.rows);
    expect(now.rows[0]!.cmd).toContain('テスト引数');
    expect(now.rows[0]!.birth).toMatch(/^\d+0$/);
    expect(reader.getReaderStats().legacyCalls).toBe(0);
  }, 60_000);

  test('port: both list this process on a listening port, and none after it closes', async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const old = await oneShotTable([process.pid], port);
    const now = await readerTable([process.pid], port);
    expect(old.portOwners).toContain(process.pid);
    expect(now.portOwners).toContain(process.pid);
    expect([old.portOwnersKnown, now.portOwnersKnown]).toEqual([true, true]);
    await new Promise((r) => server.close(r));
    const oldClosed = await oneShotTable([process.pid], port);
    const nowClosed = await readerTable([process.pid], port);
    expect([oldClosed.portOwners, nowClosed.portOwners]).toEqual([[], []]);
    expect([oldClosed.portOwnersKnown, nowClosed.portOwnersKnown]).toEqual([true, true]);
  }, 90_000);

  test('resource: same identity and columns; CPU and memory within tolerance', async () => {
    reader.setPersistentReaderEnabled(false);
    const old = await readResourceSnapshot();
    reader.setPersistentReaderEnabled(true);
    const now = await readResourceSnapshot();
    const a = old.find((r) => r.pid === target.pid)!;
    const b = now.find((r) => r.pid === target.pid)!;
    expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
    for (const k of IDENTITY) expect(b[k]).toEqual(a[k]);
    expect(b.cpuTimeMs!).toBeGreaterThanOrEqual(a.cpuTimeMs!);
    expect(b.cpuTimeMs! - a.cpuTimeMs!).toBeLessThanOrEqual(2000);
    const tolerance = Math.max(1024, a.workingSetKb! * 0.2);
    expect(Math.abs(b.workingSetKb! - a.workingSetKb!)).toBeLessThanOrEqual(tolerance);
    expect(keysOf(now)).toEqual(keysOf(old));
  }, 60_000);

  test('cpu: same parent, CPU within tolerance, and ticks read as ms', async () => {
    reader.setPersistentReaderEnabled(false);
    const old = await readProcessSnapshot();
    reader.setPersistentReaderEnabled(true);
    const now = await readProcessSnapshot();
    const a = old.rows.find((r) => r.pid === target.pid)!;
    const b = now.rows.find((r) => r.pid === target.pid)!;
    expect(b.ppid).toBe(a.ppid);
    expect(b.cpuMs).toBeGreaterThanOrEqual(a.cpuMs);
    expect(b.cpuMs - a.cpuMs).toBeLessThanOrEqual(2000);
    const self = now.rows.find((r) => r.pid === process.pid)!;
    const usage = process.cpuUsage();
    expect(Math.abs(self.cpuMs - (usage.user + usage.system) / 1000)).toBeLessThanOrEqual(3000);
    expect(now.samplerPid).not.toBe(old.samplerPid);
  }, 60_000);

  test('a reader exits by itself when its owner exits, even with stdin open', async () => {
    const owner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const child = reader.spawnReaderChild(owner.pid!);
    const exited = new Promise<boolean>((resolve) => {
      child.on('exit', () => resolve(true));
      setTimeout(() => resolve(false), 12_000);
    });
    expect(await exited).toBe(true);
  }, 20_000);

  test('a reader owned by this process answers, then exits on EOF within 3 s', async () => {
    const child = reader.spawnReaderChild(process.pid);
    let text = '';
    const line = new Promise<string>((resolve) => {
      child.stdout!.on('data', (chunk) => {
        text += String(chunk);
        if (text.includes('\n')) resolve(text.slice(0, text.indexOf('\n')));
      });
    });
    const req = { id: 1, kind: 'table', pids: [process.pid], withPort: false, port: 3001 };
    child.stdin!.write(JSON.stringify(req) + '\n');
    const msg = JSON.parse(await line) as { id: number; ok: boolean; body: string };
    expect(msg.id).toBe(1);
    expect(msg.ok).toBe(true);
    expect(parse.parseWindowsTable(msg.body)).toBeTruthy();
    const exited = new Promise<boolean>((resolve) => {
      child.on('exit', () => resolve(true));
      setTimeout(() => resolve(false), 3_000);
    });
    child.stdin!.end();
    expect(await exited).toBe(true);
  }, 30_000);
});
