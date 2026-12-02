/**
 * run-gate-coverage.test.ts
 *
 * Tests runTestSuiteGate's coverage-floor wiring: a run that exits 0 but leaves
 * no lcov.info must fail the gate (non-zero) and print the test process's
 * recorded cwd plus the coverage dir state. Uses a fake spawn for the exit-code
 * matrix and one real `bun test` run for the end-to-end cwd record.
 * Separate from run-gate.test.ts, which covers the pure helpers only.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { TestSuiteGate } from './ci-gates';
import { TEST_CWD_RECORD_ENV, writeTestCwdRecord } from './coverage-floor';
import { runTestSuiteGate } from './run-gate';

const GUARD_PRELOAD = resolve(import.meta.dir, '..', 'tests', 'setup', 'global-state-guard.ts');
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Creates a backend dir holding the given test files and an absolute-path manifest. */
function makeBackend(files: Record<string, string>): { backendDir: string; manifest: string } {
  const backendDir = tempDir('run-gate-cov-');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(backendDir, rel)), { recursive: true });
    writeFileSync(join(backendDir, rel), body);
  }
  const manifest = join(backendDir, 'manifest.txt');
  writeFileSync(manifest, Object.keys(files).join('\n') + '\n');
  return { backendDir, manifest };
}

function gateFor(manifest: string, args: string[] = ['--coverage']): TestSuiteGate {
  return {
    kind: 'test-suite',
    id: 'coverage-wiring-test',
    description: 'coverage wiring test gate',
    manifest,
    args,
    coverageFloor: { linesPct: 1, functionsPct: 1 },
  };
}

type SpawnOptions = { cwd?: string; env?: Record<string, string | undefined> };

/**
 * Fake Bun.spawn: runs `effect` with the spawn options (as the child would see
 * them), then resolves `exited` with the given code.
 */
function fakeSpawn(code: number, pid: number, effect: (opts: SpawnOptions) => void) {
  const fn = (_cmd: string[], opts: SpawnOptions) => {
    effect(opts);
    return { pid, exited: Promise.resolve(code) } as unknown as ReturnType<typeof Bun.spawn>;
  };
  return fn as unknown as typeof Bun.spawn;
}

let errors: string[] = [];
let spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    }),
    spyOn(console, 'log').mockImplementation(() => {}),
  ];
});

afterEach(() => {
  for (const s of spies) s.mockRestore();
});

describe('runTestSuiteGate coverage floor (fake spawn)', () => {
  it('(a) exit 0 without lcov fails non-zero and prints the recorded cwd and coverage dir', async () => {
    const { backendDir, manifest } = makeBackend({ 'a.test.ts': '' });
    const elsewhere = tempDir('run-gate-elsewhere-');
    let recordDir: string | undefined;
    const spawn = fakeSpawn(0, 31337, (opts) => {
      recordDir = opts.env?.[TEST_CWD_RECORD_ENV];
      expect(opts.cwd).toBe(backendDir);
      writeTestCwdRecord(recordDir as string, {
        pid: 31337,
        cwd: elsewhere,
        source: 'exit',
        recordedAt: '2026-12-03T00:00:00.000Z',
      });
    });

    const code = await runTestSuiteGate(gateFor(manifest), null, { backendDir, spawn });

    expect(code).not.toBe(0);
    const log = errors.join('\n');
    expect(log).toContain('lcov.info was not written');
    expect(log).toContain(`test process cwd (pid 31337, source exit`);
    expect(log).toContain(elsewhere);
    expect(log).toContain(`coverage dir: absent (${join(backendDir, 'coverage')})`);
    expect(recordDir).toBeDefined();
  });

  it('(b) exit 0 with lcov written passes', async () => {
    const { backendDir, manifest } = makeBackend({ 'a.test.ts': '' });
    const spawn = fakeSpawn(0, 1, (opts) => {
      mkdirSync(join(opts.cwd as string, 'coverage'), { recursive: true });
      writeFileSync(
        join(opts.cwd as string, 'coverage', 'lcov.info'),
        'LF:10\nLH:9\nFNF:2\nFNH:2\n',
      );
    });
    expect(await runTestSuiteGate(gateFor(manifest), null, { backendDir, spawn })).toBe(0);
    expect(errors.join('\n')).not.toContain('diagnostics:');
  });

  it('(c) a non-zero test exit is passed through without diagnostics', async () => {
    const { backendDir, manifest } = makeBackend({ 'a.test.ts': '' });
    const spawn = fakeSpawn(3, 1, () => {});
    expect(await runTestSuiteGate(gateFor(manifest), null, { backendDir, spawn })).toBe(3);
    expect(errors.join('\n')).not.toContain('diagnostics:');
  });

  it('(d) a --files-filtered subset skips the floor even without lcov', async () => {
    // NOTE: This key is registered in ci-gate-triggers.json; a non-matching change excludes it.
    const { backendDir, manifest } = makeBackend({
      'scripts/gen-boundary-guide.test.ts': '',
      'unregistered.test.ts': '',
    });
    let ran = 0;
    const spawn = fakeSpawn(0, 1, () => {
      ran++;
    });
    const code = await runTestSuiteGate(gateFor(manifest), ['no/such/trigger.xyz'], {
      backendDir,
      spawn,
    });
    expect(code).toBe(0);
    expect(ran).toBe(1);
    expect(errors.join('\n')).not.toContain('lcov.info was not written');
  });

  it('removes the record dir after the run', async () => {
    const { backendDir, manifest } = makeBackend({ 'a.test.ts': '' });
    let recordDir = '';
    const spawn = fakeSpawn(3, 1, (opts) => {
      recordDir = opts.env?.[TEST_CWD_RECORD_ENV] as string;
    });
    await runTestSuiteGate(gateFor(manifest), null, { backendDir, spawn });
    expect(recordDir).not.toBe('');
    expect(() => mkdtempSync(join(recordDir, 'x'))).toThrow();
  });
});

describe('runTestSuiteGate coverage floor (real bun test)', () => {
  it('(e) a test that chdirs away and never returns is named in the diagnostics', async () => {
    const moved = tempDir('run-gate-moved-');
    const body = [
      "import { test, expect } from 'bun:test';",
      "test('moves away', () => {",
      `  process.chdir(${JSON.stringify(moved)});`,
      '  expect(1).toBe(1);',
      '});',
      '',
    ].join('\n');
    const { backendDir, manifest } = makeBackend({ 'leaves-cwd.test.ts': body });
    const gate = gateFor(manifest, [
      '--coverage',
      '--coverage-reporter=text',
      '--preload',
      GUARD_PRELOAD,
    ]);

    const code = await runTestSuiteGate(gate, null, { backendDir });

    expect(code).not.toBe(0);
    const log = errors.join('\n');
    expect(log).toContain('lcov.info was not written');
    // The bun test child (not run-gate) recorded the cwd it was left in.
    // NOTE: bun 1.3.13 (Windows) never fires the preload's process 'exit' hook, so the
    // final cwd is guaranteed by the preload recording every successful process.chdir.
    expect(log).toMatch(/test process cwd \(pid \d+, source chdir/);
    expect(log).toContain(moved);
    expect(log).not.toContain(`gate process cwd: ${moved}`);
    expect(log).toContain('coverage dir: absent');
  }, 60_000);

  it('(f) a chdir in the last afterAll is the cwd the diagnostics report', async () => {
    const movedA = tempDir('run-gate-body-');
    const movedB = tempDir('run-gate-afterall-');
    const body = [
      "import { afterAll, test, expect } from 'bun:test';",
      'afterAll(() => {',
      `  process.chdir(${JSON.stringify(movedB)});`,
      '});',
      "test('moves away in the body', () => {",
      `  process.chdir(${JSON.stringify(movedA)});`,
      '  expect(1).toBe(1);',
      '});',
      '',
    ].join('\n');
    const { backendDir, manifest } = makeBackend({ 'afterall-cwd.test.ts': body });
    const gate = gateFor(manifest, [
      '--coverage',
      '--coverage-reporter=text',
      '--preload',
      GUARD_PRELOAD,
    ]);

    const code = await runTestSuiteGate(gate, null, { backendDir });

    expect(code).not.toBe(0);
    const log = errors.join('\n');
    expect(log).toMatch(/test process cwd \(pid \d+, source chdir/);
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(log).toMatch(new RegExp(`\\): ${escape(movedB)}$`, 'm'));
    expect(log).not.toMatch(new RegExp(`\\): ${escape(movedA)}$`, 'm'));
    expect(log).toContain('coverage dir: absent');
  }, 60_000);
});
