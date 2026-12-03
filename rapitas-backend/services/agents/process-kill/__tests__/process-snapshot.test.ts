/**
 * process-snapshot.test
 *
 * Task 1637: a failed or empty process-table read is logged at warn with what
 * went wrong. Nothing here runs a real process.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as childProcess from 'child_process';
import { bindChildProcess } from '../../../../../scripts/process-kill/verified-kill.cjs';
import { listWindowsProcessSnapshot, type SnapshotDeps } from '../process-snapshot';

const MESSAGE = '[process-tree-kill] snapshot enumeration failed';
const KEYS = [
  'code',
  'durationMs',
  'errorMessage',
  'errorName',
  'kind',
  'signal',
  'status',
  'stderrHead',
  'stdoutLength',
];

/** Run one read with a fixed 250 ms duration and collect the warnings. */
function run(read: NonNullable<SnapshotDeps['read']>) {
  const warns: Array<{ fields: Record<string, unknown>; message: string }> = [];
  let clock = 1_000;
  const result = listWindowsProcessSnapshot({
    read,
    now: () => (clock += 250),
    warn: (fields, message) => warns.push({ fields: { ...fields }, message }),
  });
  return { result, warns };
}

const failWith = (err: unknown) =>
  run(() => {
    throw err;
  });

describe('listWindowsProcessSnapshot failure logging', () => {
  test('warns with kind, code, signal, status, stderr head, length and duration', () => {
    const err = Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      signal: 'SIGTERM',
      status: null,
      stderr: 'slow CIM',
      stdoutLength: 12,
      spawnargs: ['-Command', 'FULL-SCRIPT-TEXT'],
      tableFailureKind: 'spawn',
    });
    const { result, warns } = failWith(err);
    expect(result).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0].message).toBe(MESSAGE);
    expect(Object.keys(warns[0].fields).sort()).toEqual(KEYS);
    expect(warns[0].fields).toEqual({
      kind: 'spawn',
      errorName: 'Error',
      errorMessage: 'spawnSync powershell.exe ETIMEDOUT',
      code: 'ETIMEDOUT',
      signal: 'SIGTERM',
      status: null,
      stderrHead: 'slow CIM',
      stdoutLength: 12,
      durationMs: 250,
    });
    expect(JSON.stringify(warns[0].fields)).not.toContain('FULL-SCRIPT-TEXT');
  });

  test('zero rows without an exception is reported as empty', () => {
    const { result, warns } = run(() => ({ rows: [] }));
    expect(result).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(Object.keys(warns[0].fields).sort()).toEqual(KEYS);
    expect(warns[0].fields.kind).toBe('empty');
    expect(warns[0].fields.errorMessage).toBeNull();
    expect(warns[0].fields.durationMs).toBe(250);
  });

  test.each([['plain text'], [null], [undefined]])('a thrown %p is still recorded', (thrown) => {
    const { result, warns } = failWith(thrown);
    expect(result).toEqual([]);
    expect(warns[0].fields).toMatchObject({
      kind: 'unknown',
      errorName: null,
      errorMessage: String(thrown),
      code: null,
      signal: null,
      status: null,
      stderrHead: null,
      stdoutLength: null,
    });
  });

  test('a thrown value that cannot become a string does not break the fail-soft', () => {
    const { result, warns } = failWith(Object.create(null));
    expect(result).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0].fields).toMatchObject({ kind: 'unknown', errorMessage: '[unprintable]' });
  });

  test('secrets are masked before the text is cut', () => {
    // The secret straddles the 1000-character cut: cutting first would leave
    // `sk-aa`, too short for the mask to recognise. Keep the dummy low-entropy
    // and away from words like "password" so secret scanning does not flag it.
    const stderr = `${'x'.repeat(994)} sk-aaaaaaaaaa tail`;
    const err = Object.assign(new Error(`token=qqqqwwww ${'m'.repeat(600)}`), { stderr });
    const { warns } = failWith(err);
    const { stderrHead, errorMessage } = warns[0].fields as Record<string, string>;
    expect(stderrHead).toHaveLength(1000);
    expect(stderrHead).not.toContain('sk-a');
    expect(errorMessage).toHaveLength(500);
    expect(errorMessage).not.toContain('qqqq');
  });

  test.each([
    [`Unexpected token 'x', "{"cmd":"hidden-fragment"... is not valid JSON`],
    [`JSON Parse error: Unrecognized token 'hidden-fragment'`],
    [`JSON Parse error: Unterminated string "hidden-fragment`],
  ])('a parse error drops the quoted input fragment: %s', (message) => {
    const err = Object.assign(new SyntaxError(message), { tableFailureKind: 'parse' });
    const { warns } = failWith(err);
    expect(warns[0].fields.errorMessage).toContain('"…"');
    expect(warns[0].fields.errorMessage).not.toContain('hidden-fragment');
  });

  test('a successful read maps the rows and warns nothing', () => {
    const { result, warns } = run(() => ({
      rows: [{ pid: 5, ppid: 1, birth: '10', exe: 'node.exe', cmd: 'node a' }],
    }));
    expect(result).toEqual([
      { pid: 5, ppid: 1, birth: '10', exe: 'node.exe', name: 'node.exe', cmd: 'node a' },
    ]);
    expect(warns).toEqual([]);
  });
});

describe('the real read path', () => {
  const originalPlatform = process.platform;
  beforeAll(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    bindChildProcess({
      spawnSync: () => ({
        error: Object.assign(new Error('spawnSync powershell.exe ENOBUFS'), { code: 'ENOBUFS' }),
        signal: 'SIGTERM',
        status: null,
        stderr: 'too much output',
        stdout: 'abc',
      }),
    });
  });
  afterAll(() => {
    bindChildProcess(childProcess);
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  test('a spawnSync failure reaches the warning with its details', () => {
    const warns: Array<Record<string, unknown>> = [];
    expect(listWindowsProcessSnapshot({ warn: (fields) => warns.push({ ...fields }) })).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      kind: 'spawn',
      code: 'ENOBUFS',
      signal: 'SIGTERM',
      stderrHead: 'too much output',
      stdoutLength: 3,
    });
    expect(typeof warns[0].durationMs).toBe('number');
  });
});
