/**
 * snapshot-reader.test
 *
 * Task 1578: the shared process listing must be read asynchronously (execFile,
 * never spawnSync) and carry the CPU and memory columns the resource sampler
 * used to get from one `tasklist /v` launch per agent. Its birth expression
 * must stay identical to process-table.cjs, or every identity check fails.
 *
 * Task 1682: with the persistent reader on, repeated reads start one reader
 * instead of one powershell.exe per call; a dead or silent reader costs exactly
 * one one-shot read and is replaced.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as realChildProcess from 'child_process';
import { EventEmitter } from 'events';

type Callback = (err: Error | null, stdout: string, stderr: string) => void;
const calls = { execFile: [] as Array<{ file: string; args: string[] }>, spawnSync: 0 };
let pendingCallback: Callback | null = null;
let autoReply: string | null = null;

/** A fake reader child: answers each request line through `behave`. */
type FakeReader = EventEmitter & { pid: number; kills: number; reply: (o: object) => void };
const readers: FakeReader[] = [];
let behave: ((req: { id: number }, child: FakeReader) => void) | undefined;
const answer = (req: { id: number }, child: FakeReader) =>
  child.reply({ id: req.id, ok: true, body: resourceBody(200 + readers.indexOf(child)) });

function fakeSpawn(): FakeReader {
  const child = Object.assign(new EventEmitter(), {
    pid: 2_000_000_000 + readers.length,
    kills: 0,
  });
  const out = Object.assign(new EventEmitter(), { setEncoding() {}, ref() {}, unref() {} });
  const reply = (o: object) => out.emit('data', JSON.stringify(o) + '\n');
  const stdin = Object.assign(new EventEmitter(), {
    ref() {},
    unref() {},
    end() {},
    write(text: string) {
      const msg = JSON.parse(text);
      if ('id' in msg) setImmediate(() => (behave ?? answer)(msg, fake));
      return true;
    },
  });
  const fake = Object.assign(child, {
    stdout: out,
    stdin,
    reply,
    ref() {},
    unref() {},
    kill() {
      fake.kills += 1;
    },
  });
  readers.push(fake);
  return fake;
}

mock.module('child_process', () => ({
  ...realChildProcess,
  execFile: (file: string, args: string[], _opts: unknown, cb: Callback) => {
    calls.execFile.push({ file, args });
    pendingCallback = cb;
    const body = autoReply;
    if (body !== null) setImmediate(() => cb(null, body, ''));
    return { pid: 7000 + calls.execFile.length };
  },
  spawnSync: () => {
    calls.spawnSync += 1;
    return { error: new Error('spawnSync must not be used'), status: null };
  },
  spawn: () => fakeSpawn(),
}));

const { readResourceSnapshot, parseResourceTable, WINDOWS_BIRTH_EXPR } =
  await import('./snapshot-reader');
const reader = await import('../../../../scripts/process-kill/table/persistent-reader.cjs');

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
  test('is the same text the one-shot table and the persistent reader use', () => {
    expect(WINDOWS_BIRTH_EXPR.length).toBeGreaterThan(20);
    for (const file of ['parse.cjs', 'reader-script.cjs']) {
      const text = readFileSync(
        join(import.meta.dir, '../../../../scripts/process-kill/table', file),
        'utf8',
      );
      expect(text).toContain(WINDOWS_BIRTH_EXPR);
    }
  });
});

const resourceBody = (pid: number) =>
  JSON.stringify({
    rows: [{ pid, ppid: 1, birth: '6390', exe: 'x.exe', cmd: 'x', k: 0, u: 0, ws: 0 }],
  });

describe('readResourceSnapshot through the persistent reader', () => {
  beforeEach(() => {
    calls.execFile.length = 0;
    readers.length = 0;
    behave = undefined;
    autoReply = resourceBody(111);
    reader.resetPersistentReader();
    reader.setPersistentReaderEnabled(true);
  });
  afterEach(() => {
    autoReply = null;
    reader.resetPersistentReader();
  });

  test('is off by default under bun test (NODE_ENV=test), even after the backend binding', () => {
    reader.setPersistentReaderEnabled(null);
    reader.enableByDefault();
    expect(reader.isPersistentReaderEnabled()).toBe(false);
  });

  test('10 reads start one reader and no powershell; disabled, 10 reads start 10', async () => {
    for (let i = 0; i < 10; i++) expect((await readResourceSnapshot())[0]!.pid).toBe(200);
    expect(readers.length).toBe(1);
    expect(calls.execFile.length).toBe(0);
    reader.setPersistentReaderEnabled(false);
    for (let i = 0; i < 10; i++) expect((await readResourceSnapshot())[0]!.pid).toBe(111);
    expect(calls.execFile.length).toBe(10);
    expect(readers.length).toBe(1);
  });

  test('a reader that dies costs one one-shot read, and the next read starts a new one', async () => {
    behave = (_req, child) => child.emit('exit', 1, null);
    expect((await readResourceSnapshot())[0]!.pid).toBe(111);
    expect(calls.execFile.length).toBe(1);
    behave = undefined;
    expect((await readResourceSnapshot())[0]!.pid).toBe(201);
    expect(readers.length).toBe(2);
    expect(calls.execFile.length).toBe(1);
  });

  test('a silent reader times out: one one-shot read, a kill, and a new reader next time', async () => {
    // NOTE: A reader is killed only after timeoutsToKill timeouts in a row
    // (persistent-reader.test.cjs pins the slow-reader cases); 1 keeps this the stuck case.
    // startupGraceMs and holdMs 0: kill at once and replace on the next read.
    reader.configurePersistentReader({
      maxReaderWaitMs: 50,
      timeoutsToKill: 1,
      startupGraceMs: 0,
      holdMs: 0,
    });
    behave = () => {};
    expect((await readResourceSnapshot())[0]!.pid).toBe(111);
    expect(calls.execFile.length).toBe(1);
    expect(readers[0]!.kills).toBe(1);
    behave = undefined;
    expect((await readResourceSnapshot())[0]!.pid).toBe(201);
    expect(readers.length).toBe(2);
  });
});
