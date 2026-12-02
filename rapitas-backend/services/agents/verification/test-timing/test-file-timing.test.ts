/**
 * test-file-timing.test
 *
 * Per-file times of a timed-out scoped `bun test` run must survive every path
 * to the `test` check's `details` without changing the verdict (task 1722).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as triage from '../test-triage';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { mergeChecks } from '../verifier-project-lint';
import { testProject } from '../verifier-project-typecheck-test';
import {
  attachTiming,
  formatTimingNote,
  preloadArgument,
  runTimedTests,
  type TimedRun,
} from './test-file-timing';

const ENV_KEYS = ['RAPITAS_VERIFY_TESTS', 'RAPITAS_TEST_TRIAGE'] as const;
const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `src/${name}.test.ts`);
// Seconds each file took; the last one was still running when the run stopped.
const SECONDS = [3, 40, 2, 60, 5, 90, 1];
const HEADING = '時間のかかったテストファイル';
const UNAVAILABLE = 'ファイル別の時間は取得できませんでした';

let root: string;
let saved: Array<string | undefined>;

function put(file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

beforeEach(() => {
  saved = ENV_KEYS.map((key) => process.env[key]);
  ENV_KEYS.forEach((key) => delete process.env[key]);
  root = mkdtempSync(join(tmpdir(), 'rapitas-timing-test-'));
});

afterEach(() => {
  ENV_KEYS.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  });
  rmSync(root, { recursive: true, force: true });
});

/** Timing lines for FILES that end at `end`, in run order. */
function timingLines(end: number): string {
  let at = end - SECONDS.reduce((total, s) => total + s, 0) * 1000;
  return FILES.map((file, i) => {
    const line = JSON.stringify({ file: join(root, file), at });
    at += SECONDS[i]! * 1000;
    return line;
  }).join('\n');
}

/** A runner that behaves like a timed-out child that had written its timing lines. */
const timedOutRun: TimedRun = async (_command, _cwd, _timeoutMs, env) => {
  const target = env.RAPITAS_TEST_TIMING_FILE;
  if (target) writeFileSync(target, `${timingLines(Date.now())}\n`);
  return { code: 124, stdout: 'x'.repeat(5_000), stderr: '', failure: 'timeout' };
};

function bunProject(): string[] {
  put('package.json', '{"scripts":{"test":"bun test"}}');
  for (const file of FILES) put(file, '');
  return FILES;
}

/** The merged `test` check, through both merges of the empty-diff path. */
function mergedTwice(check: VerificationCheck): VerificationCheck {
  return mergeChecks('test', [mergeChecks('test', [check])]);
}

/** The five rows: four slowest finished files plus the one still running. */
function expectTopFive(details: string): void {
  const rows = details.split('\n').filter((line) => line.startsWith('- src/'));
  expect(rows.map((row) => row.split(' ')[1])).toEqual([
    'src/f.test.ts:',
    'src/d.test.ts:',
    'src/b.test.ts:',
    'src/e.test.ts:',
    'src/g.test.ts:',
  ]);
  expect(rows[0]).toContain('90.0s');
  expect(rows[4]).toContain('実行中');
  expect(details.split(HEADING).length - 1).toBe(1);
}

describe('formatTimingNote', () => {
  const at = (file: string, seconds: number) =>
    JSON.stringify({ file: join(tmpdir(), 'p', file), at: seconds * 1000 });
  const note = (raw: string, endedAt = 100_000) =>
    formatTimingNote(raw, join(tmpdir(), 'p'), endedAt, 300_000);

  test('keeps five rows, slowest first, with the running file even when it is not slow', () => {
    const lines = timingLines(1_000_000);
    expectTopFive(formatTimingNote(lines, root, 1_000_000, 300_000));
  });

  test('exactly five files are all listed and a sixth is dropped', () => {
    const five = [0, 1, 2, 3, 4].map((i) => at(`f${i}.test.ts`, i)).join('\n');
    expect(note(five).match(/^- /gm)).toHaveLength(5);
    expect(note(`${five}\n${at('f5.test.ts', 5)}`).match(/^- /gm)).toHaveLength(5);
  });

  test('one file is reported as running until the runner returned', () => {
    expect(note(at('only.test.ts', 40))).toContain('- only.test.ts: 60.0s（実行中）');
  });

  test('skips broken lines and lines written after the runner returned', () => {
    const raw = [
      at('a.test.ts', 10),
      '{"file":"half',
      'null',
      '{"file":1,"at":2}',
      at('late.test.ts', 101),
    ].join('\n');
    const text = note(raw);
    expect(text).toContain('- a.test.ts: 90.0s（実行中）');
    expect(text).not.toContain('late.test.ts');
    expect(text.match(/^- /gm)).toHaveLength(1);
  });

  test('a file starting exactly when the runner returned is kept', () => {
    expect(note(at('edge.test.ts', 100))).toContain('- edge.test.ts: 0.0s（実行中）');
  });

  test('consecutive lines of one file count once', () => {
    const text = note([at('a.test.ts', 10), at('a.test.ts', 20)].join('\n'));
    expect(text.match(/^- /gm)).toHaveLength(1);
    expect(text).toContain('90.0s');
  });

  test('says so when nothing was recorded', () => {
    for (const raw of ['', '\n', 'garbage']) expect(note(raw)).toContain(UNAVAILABLE);
  });

  test('shortens a long path from the front', () => {
    const row = note(at(`${'d'.repeat(80)}/${'e'.repeat(80)}.test.ts`, 1))
      .split('\n')
      .find((line) => line.startsWith('- '))!;
    expect(row).toContain('...');
    expect(row.slice(2, row.lastIndexOf(': '))).toHaveLength(100);
  });
});

describe('preloadArgument', () => {
  test('quotes an existing script as one argument with forward slashes', () => {
    put('with space/preload.ts', '');
    const arg = preloadArgument(join(root, 'with space', 'preload.ts'));
    expect(arg).toMatch(/^--preload="[^"]*with space\/preload\.ts"$/);
  });

  test('is omitted when the script is missing or not shell safe', () => {
    put('x$y/preload.ts', '');
    expect(preloadArgument(join(root, 'missing.ts'))).toBeNull();
    expect(preloadArgument(join(root, 'x$y', 'preload.ts'))).toBeNull();
  });
});

describe('runTimedTests', () => {
  test('adds the preload and env to bun commands only', async () => {
    const seen: Array<{ command: string; target?: string }> = [];
    const run: TimedRun = async (command, _cwd, _ms, env) => {
      seen.push({ command, target: env.RAPITAS_TEST_TIMING_FILE });
      return { code: 0, stdout: '', stderr: '' };
    };
    const commands = ['bun test --isolate "a"', 'npx vitest run "a"', 'node --test "a.test.cjs"'];
    const result = await runTimedTests(commands, root, { timeoutMs: 1_000, run });
    expect(seen[0]!.command).toContain('--preload="');
    expect(seen[0]!.target).toBeTruthy();
    for (const other of seen.slice(1)) {
      expect(other.command).not.toContain('--preload');
      expect(other.target).toBe(process.env.RAPITAS_TEST_TIMING_FILE);
    }
    expect(result.timingNote).toBeUndefined();
  });

  test('keeps one note per timed-out command, each in its own directory', async () => {
    const targets: string[] = [];
    const run: TimedRun = async (command, cwd, ms, env) => {
      targets.push(env.RAPITAS_TEST_TIMING_FILE!);
      return timedOutRun(command, cwd, ms, env);
    };
    const result = await runTimedTests(['bun test "a"', 'bun test "b"'], root, {
      timeoutMs: 300_000,
      run,
    });
    expect(result.timingNote!.split(HEADING)).toHaveLength(3);
    expect(new Set(targets).size).toBe(2);
    expect(result.failures[0]).toBe('bun test "a" failed:\ntimed out after 300s');
  });

  test('an unreadable timing file keeps the result and says it was not measured', async () => {
    const run: TimedRun = async () => ({ code: 124, stdout: '', stderr: '' });
    const result = await runTimedTests(['bun test "a"'], root, { timeoutMs: 1_000, run });
    expect(result.measured.exitCode).toBe(124);
    expect(result.timingNote).toContain(UNAVAILABLE);
  });

  test('a success and an ordinary failure carry no note', async () => {
    for (const code of [0, 1]) {
      const run: TimedRun = async () => ({ code, stdout: 'boom', stderr: '' });
      const result = await runTimedTests(['bun test "a"'], root, { timeoutMs: 1_000, run });
      expect(result.timingNote).toBeUndefined();
      expect(result.failures).toEqual(code === 0 ? [] : ['bun test "a" failed:\nboom']);
    }
  });

  test('attachTiming leaves a check without a note untouched', () => {
    const check: VerificationCheck = {
      name: 'test',
      ran: true,
      ok: true,
      errorCount: 0,
      details: 'd',
    };
    expect(attachTiming(check, undefined)).toBe(check);
    const long = attachTiming({ ...check, details: 'x'.repeat(5_000) }, 'note');
    expect(long.details).toHaveLength(MAX_DETAIL_CHARS);
    expect(long.details.startsWith('note\n\nxx')).toBe(true);
  });
});

describe('testProject + mergeChecks after a timeout', () => {
  async function check(skipTriage = false): Promise<VerificationCheck> {
    const files = bunProject();
    const result = await testProject(root, root, files, { skipTriage, run: timedOutRun });
    return result!;
  }

  test('without triage', async () => {
    const result = await check(true);
    expect(result).toMatchObject({ ran: true, ok: false, errorCount: 1, exitCode: 124 });
    const merged = mergedTwice(result);
    expect(merged).toMatchObject({ ok: false, errorCount: 1, exitCode: 124 });
    expectTopFive(merged.details);
    expect(merged.details).toContain('timed out after 300s');
  });

  const outcomes = [
    ['triage passes', { preExisting: [FILES[0]!], newFailures: [] }, true, 0, undefined],
    ['triage fails', { preExisting: [], newFailures: [FILES[0]!] }, false, 1, undefined],
    ['triage is indeterminate', null, true, 0, true],
  ] as const;

  test.each(outcomes)('%s', async (_name, outcome, ok, errorCount, indeterminate) => {
    const spy = spyOn(triage, 'triageTestFailures').mockResolvedValue(
      outcome && {
        preExisting: [...outcome.preExisting],
        newFailures: [...outcome.newFailures],
      },
    );
    try {
      const result = await check();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ ok, errorCount, exitCode: 124 });
      expect(result.indeterminate).toBe(indeterminate);
      const merged = mergedTwice(result);
      expect(merged).toMatchObject({ ok, errorCount, exitCode: 124 });
      expect(merged.indeterminate).toBe(indeterminate);
      expectTopFive(merged.details);
    } finally {
      spy.mockRestore();
    }
  });

  test('the note stays first and single beside another long failure', async () => {
    const timed = await check(true);
    const other: VerificationCheck = {
      name: 'test',
      ran: true,
      ok: false,
      errorCount: 1,
      details: 'y'.repeat(MAX_DETAIL_CHARS),
    };
    const merged = mergeChecks('test', [mergeChecks('test', [other, timed]), other]);
    expect(merged.details.startsWith(HEADING)).toBe(true);
    expect(merged.errorCount).toBe(3);
    expectTopFive(merged.details);
  });

  test('merging checks without a note adds no timing field', () => {
    const failed: VerificationCheck = {
      name: 'test',
      ran: true,
      ok: false,
      errorCount: 1,
      details: 'plain failure',
    };
    const merged = mergeChecks('test', [failed]);
    expect(merged.details).toBe('plain failure');
    expect(merged.timingNote).toBeUndefined();
  });

  test('計時注記がないときは空の本文の区切りも維持する', () => {
    const failed: VerificationCheck = {
      name: 'test',
      ran: true,
      ok: false,
      errorCount: 1,
      details: '',
    };
    expect(mergeChecks('test', [failed, { ...failed, details: 'failure' }]).details).toBe(
      '\n\nfailure',
    );
  });

  test('注記直後の空行で切り詰めても再統合で二重掲載しない', () => {
    const note = 'n'.repeat(MAX_DETAIL_CHARS - 1);
    const timed = attachTiming(
      {
        name: 'test',
        ran: true,
        ok: false,
        errorCount: 1,
        details: 'failure',
      },
      note,
    );
    expect(mergedTwice(timed).details).toBe(note);
  });
});
