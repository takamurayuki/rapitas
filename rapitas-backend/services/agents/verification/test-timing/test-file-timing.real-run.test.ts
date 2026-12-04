/**
 * test-file-timing.real-run.test
 *
 * Timing of real `bun test` children (task 1722). The cutoff starts only after
 * both fixture files are confirmed to be running, so a slow bun start on a
 * loaded host cannot decide the result. Formatting and the merge paths are
 * covered by test-file-timing.test.ts.
 *
 * This file stops on Linux CI at times, cause unidentified (task 1784): a
 * watchdog fails the run after 180 s and prints where it stopped.
 */
// NOTE: Must stay the first import, so a stop while the later ones load is seen.
import { realRunWatchdog } from './__tests__/real-run-watchdog-arm';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnQuiet } from '../quiet-verification';
import { mergeChecks } from '../verifier-project-lint';
import { testProject } from '../verifier-project-typecheck-test';
import { killProcessTree, runCmd } from '../verify-command-runner';
import { runTimedTests, type TimedRun } from './test-file-timing';

const ENV_KEYS = ['RAPITAS_VERIFY_TESTS', 'RAPITAS_TEST_TRIAGE'] as const;
const START_LIMIT_MS = 40_000;
const CUTOFF_MS = 2_000;
const EXIT_LIMIT_MS = 15_000;
const TEST_LIMIT_MS = 75_000;
// Written by the fixture test bodies — not the timing file under test, or a
// broken preload would look like a slow start.
const MARKERS = ['marker-seen', 'b-started'];

type StartOutcome = 'started' | 'timeout' | 'exited';

/** Succeeds only when every marker exists AND the child is still running. */
async function waitForStart(probe: {
  started: () => boolean;
  ended: () => boolean;
  limitMs: number;
  pollMs: number;
}): Promise<StartOutcome> {
  const deadline = Date.now() + probe.limitMs;
  for (;;) {
    // A child that is gone cannot be cut off, even if it left every marker.
    if (probe.ended()) return 'exited';
    if (probe.started()) return 'started';
    if (Date.now() >= deadline) return 'timeout';
    await Bun.sleep(probe.pollMs);
  }
}

realRunWatchdog.stage('imports loaded');
afterAll(() => realRunWatchdog.disarm());

let root: string;
let saved: Array<string | undefined>;

function put(file: string, lines: string[]): void {
  writeFileSync(join(root, file), lines.join('\n'));
}

/**
 * A stopped tree keeps the directory busy until it exits. The wait must yield:
 * a blocking retry would stall that very stop.
 */
async function removeWhenReleased(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 200) throw err;
      await Bun.sleep(250);
    }
  }
}

beforeEach(() => {
  realRunWatchdog.stage('beforeEach');
  saved = ENV_KEYS.map((key) => process.env[key]);
  ENV_KEYS.forEach((key) => delete process.env[key]);
  root = mkdtempSync(join(tmpdir(), 'rapitas-timing-real-'));
  put('package.json', ['{"scripts":{"test":"bun test"}}']);
});

afterEach(async () => {
  realRunWatchdog.stage('afterEach');
  ENV_KEYS.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  });
  await removeWhenReleased(root);
}, 60_000);

describe('waitForStart', () => {
  const rows = [
    ['both markers and a live child', 2, false, 'started'],
    ['one marker until the limit', 1, false, 'timeout'],
    ['the child ends before both markers', 1, true, 'exited'],
    ['both markers but the child has ended', 2, true, 'exited'],
  ] as const;

  test.each(rows)('%s', async (_name, markers, ended, expected) => {
    const outcome = await waitForStart({
      started: () => markers === MARKERS.length,
      ended: () => ended,
      limitMs: 30,
      pollMs: 5,
    });
    expect(outcome).toBe(expected);
  });
});

describe('a real bun test run stopped by a short timeout', () => {
  test(
    'records the slow file as running and keeps the project preload',
    async () => {
      const header = "import { test } from 'bun:test';\nimport { writeFileSync } from 'node:fs';";
      const seen = 'String((globalThis as Record<string, unknown>).fixtureMarker)';
      put('bunfig.toml', ['[test]', 'preload = ["./marker.ts"]']);
      put('marker.ts', ['(globalThis as Record<string, unknown>).fixtureMarker = true;']);
      put('a-fast.test.ts', [header, `test('a', () => writeFileSync('marker-seen', ${seen}));`]);
      put('b-slow.test.ts', [
        header,
        "test('b', async () => {",
        "  writeFileSync('b-started', '');",
        '  await Bun.sleep(40_000);',
        '}, 60_000);',
      ]);

      let child: ChildProcess | undefined;
      let spawnError: Error | undefined;
      let outcome: StartOutcome | undefined;
      let waitedMs = 0;
      let timing = 'not read';
      let executedCommand = '';
      const output = { stdout: '', stderr: '' };
      const exitConfirmed = () =>
        child !== undefined && (child.exitCode !== null || child.signalCode !== null);
      const ended = () => spawnError !== undefined || exitConfirmed();

      // The real runner caps from spawn, so the child is started here and handed
      // to runCmd once both files run: its own 124 and stop logic stay in use.
      const run: TimedRun = async (command, cwd, timeoutMs, env) => {
        executedCommand = command;
        const began = Date.now();
        try {
          try {
            child = spawnQuiet(command, { cwd, shell: true, windowsHide: true, env });
          } catch (err) {
            spawnError = err instanceof Error ? err : new Error(String(err));
            outcome = 'exited';
            return { code: 1, ...output };
          }
          realRunWatchdog.stage(`child spawned pid=${child.pid}`);
          child.on('error', (err) => (spawnError = err));
          child.stdout?.on('data', (chunk: Buffer) => (output.stdout += chunk.toString()));
          child.stderr?.on('data', (chunk: Buffer) => (output.stderr += chunk.toString()));
          outcome = await waitForStart({
            started: () => MARKERS.every((file) => existsSync(join(cwd, file))),
            ended,
            limitMs: START_LIMIT_MS,
            pollMs: 50,
          });
          waitedMs = Date.now() - began;
          // 終了確認から runCmd の接続まで await を挟まない。
          if (outcome === 'started' && ended()) outcome = 'exited';
          realRunWatchdog.stage(`outcome=${outcome} after ${waitedMs}ms`);
          if (outcome !== 'started') {
            if (child.pid && !exitConfirmed()) killProcessTree(child);
            return { code: 1, ...output };
          }
          const started = child;
          const ran = await runCmd(command, cwd, { timeoutMs, spawn: () => started });
          realRunWatchdog.stage(`runCmd returned code=${ran.code}`);
          return ran;
        } finally {
          // 開始失敗でも、一時ディレクトリが消える前に診断を保存する。
          try {
            timing = readFileSync(env.RAPITAS_TEST_TIMING_FILE ?? '', 'utf8');
          } catch (err) {
            timing = `読み取りエラー: ${String(err)}`;
          }
        }
      };

      try {
        const result = await testProject(root, root, ['a-fast.test.ts', 'b-slow.test.ts'], {
          skipTriage: true,
          timeoutMs: CUTOFF_MS,
          run,
        });
        const deadline = Date.now() + EXIT_LIMIT_MS;
        while (child?.pid && !exitConfirmed() && Date.now() < deadline) await Bun.sleep(100);

        expect(outcome).toBe('started');
        expect(exitConfirmed()).toBe(true);
        const merged = mergeChecks('test', [result!]);
        expect(merged).toMatchObject({ ok: false, errorCount: 1, exitCode: 124 });
        expect(merged.details).toMatch(/- a-fast\.test\.ts: \d+\.\ds/);
        expect(merged.details).toMatch(/- b-slow\.test\.ts: \d+\.\ds（実行中）/);
        expect(merged.details).toContain('timed out after 2s');
        // A replaced bunfig preload would leave 'undefined' here.
        expect(readFileSync(join(root, 'marker-seen'), 'utf8')).toBe('true');
        console.info({
          pid: child?.pid,
          command: executedCommand,
          waitedMs,
          exitCode: child?.exitCode,
          signalCode: child?.signalCode,
        });
      } catch (err) {
        console.error({
          pid: child?.pid,
          command: executedCommand,
          outcome,
          waitedMs,
          markers: MARKERS.map((file) => [file, existsSync(join(root, file))]),
          stdout: output.stdout.slice(-2_000),
          stderr: output.stderr.slice(-2_000),
          timing,
          exitCode: child?.exitCode,
          signalCode: child?.signalCode,
          spawnError: spawnError?.message,
        });
        throw err;
      }
    },
    TEST_LIMIT_MS,
  );
});

describe('the default runner', () => {
  test(
    'hands the timing file to the bun child through its env',
    async () => {
      put('env.test.ts', [
        "import { test } from 'bun:test';",
        "import { writeFileSync } from 'node:fs';",
        "test('env', () => writeFileSync('env-seen', String(process.env.RAPITAS_TEST_TIMING_FILE)));",
      ]);

      const result = await runTimedTests(['bun test --isolate "env.test.ts"'], root, {
        timeoutMs: 60_000,
      });

      expect(result.measured.exitCode).toBe(0);
      expect(readFileSync(join(root, 'env-seen'), 'utf8')).toEndWith('timing.ndjson');
    },
    TEST_LIMIT_MS,
  );
});
