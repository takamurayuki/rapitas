import { test, expect, mock } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VerificationCheck } from './automated-verifier';
import type { CmdResult } from './verify-command-runner';

// Task 1059's schema-change gate reads Task.forbiddenChangeOverride whenever a
// taskId is passed — mock it out so this test never makes a real DB round trip.
mock.module('../../../config/database', () => ({
  prisma: { task: { findUnique: () => Promise.resolve(null) } },
  ensureDatabaseConnection: () => Promise.resolve(),
}));

let result: VerificationCheck | null = null;
const runtime = mock(async () => result);
mock.module('./runtime-verification-stage', () => ({ runRuntimeVerificationStage: runtime }));

// Exit 0 with no output: no merge-base (so the diff base is HEAD) and no changed files.
const runCmd = mock(
  async (_command: string, _cwd: string): Promise<CmdResult> => ({
    code: 0,
    stdout: '',
    stderr: '',
  }),
);
// Bun replaces the whole module, so every export must be listed here.
mock.module('./verify-command-runner', () => ({
  CMD_TIMEOUT_MS: 180_000,
  KILL_GRACE_MS: 30_000,
  killProcessTree: () => {},
  runCmd,
}));

// Guard for launch paths that bypass runCmd. Never cleared: an import-time spawn must show too.
const unexpectedSpawn = mock((): never => {
  throw new Error('this test must not start a real process');
});
const realPriority = { ...(await import('../process-priority')) };
mock.module('../process-priority', () => ({
  ...realPriority,
  spawnLowPriority: unexpectedSpawn,
  spawnLowPriorityUntracked: unexpectedSpawn,
  execFileLowPriority: unexpectedSpawn,
}));

const { runAutomatedVerification } = await import('./automated-verifier');

// Commands are faked because the dozens of real git launches per run exceeded the
// time limit on a loaded machine; real git behaviour is covered by diff-base-ref.
test('an empty diff still runs configured runtime verification and preserves its verdict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'empty-runtime-'));
  try {
    for (const [verdict, expectedThreeWay] of [
      [null, 'pass'],
      [{ name: 'runtime', ran: true, ok: true, errorCount: 0, details: 'browser passed' }, 'pass'],
      [
        {
          name: 'runtime',
          ran: false,
          ok: false,
          unverifiable: true,
          errorCount: 0,
          details: 'browser unavailable',
        },
        'fail',
      ],
      [{ name: 'runtime', ran: true, ok: false, errorCount: 1, details: 'HTTP 500' }, 'fail'],
      // task 1099: a check can be ok but attribution-indeterminate — the
      // three-way verdict must surface 'unknown', distinct from a hard 'fail'.
      [
        {
          name: 'runtime',
          ran: true,
          ok: true,
          errorCount: 0,
          details: 'baseline comparison inconclusive',
          indeterminate: true,
        },
        'unknown',
      ],
    ] as Array<[VerificationCheck | null, 'pass' | 'fail' | 'unknown']>) {
      result = verdict;
      runtime.mockClear();
      runCmd.mockClear();
      const actual = await runAutomatedVerification(root, { taskId: 906 });
      // First: a swallowed spawn error would otherwise surface as an unrelated failure.
      expect(unexpectedSpawn).not.toHaveBeenCalled();
      expect(runCmd).toHaveBeenCalled();
      const commands = runCmd.mock.calls.map(([command]) => command);
      expect(commands.filter((command) => !command.startsWith('git '))).toEqual([]);
      expect(commands).toContain('git diff HEAD --name-only --diff-filter=ACMR');
      expect(commands).toContain('git ls-files --others --exclude-standard');
      // NOTE: The changed files go to the stage (runtime-scope.ts); an empty list still runs it.
      expect(runtime).toHaveBeenCalledWith(root, 906, []);
      expect(actual.changedFiles).toEqual([]);
      expect(actual.ok).toBe(verdict?.ok ?? true);
      expect(actual.unverifiable).toBe(verdict?.unverifiable ?? false);
      expect(actual.checks.filter((c) => c.name === 'runtime')).toEqual(verdict ? [verdict] : []);
      expect(actual.verdict).toBe(expectedThreeWay);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
