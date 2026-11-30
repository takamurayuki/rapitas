/**
 * verification-test-measurement.runners.test
 *
 * Measurement against the real runners, and how mergeChecks carries the
 * measured count. Split from verification-test-measurement.test.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { parsePassedCount, runMeasuredTest } from './verification-test-measurement';

describe('実ランナーの計測境界（D1・D2）', () => {
  test.each(['成功', '全件スキップ', '対象欠落'])('Bun: %s', async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-measure-fixture-'));
    try {
      writeFileSync(
        join(dir, 'a.test.ts'),
        `import { test, expect } from 'bun:test';\ntest${kind === '全件スキップ' ? '.skip' : ''}('実測', () => expect(1).toBe(1));`,
      );
      const command = `bun test --isolate "./a.test.ts"${kind === '対象欠落' ? ' "./missing.test.ts"' : ''}`;
      const measured = await runMeasuredTest(command, dir, 10000, async (cmd, cwd) => {
        const args = cmd
          .match(/"[^"]*"|[^\s]+/g)!
          .slice(1)
          .map((s) => s.replace(/"/g, ''));
        const res = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
        return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
      });
      expect(measured.res.code).toBe(0);
      expect(measured.passedCount).toBe(kind === '成功' ? 1 : undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // NOTE: The backend CI job installs only the backend, so the frontend's vitest
  // is absent there; the real-runner check runs wherever vitest is installed.
  const VITEST_CLI = resolve('../rapitas-frontend/node_modules/vitest/vitest.mjs');
  test.skipIf(!existsSync(VITEST_CLI))(
    'Vitest の実レポートを計測し、欠落した選択ファイルは拒否する',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rapitas-vitest-fixture-'));
      const cli = VITEST_CLI;
      try {
        writeFileSync(
          join(dir, 'a.test.js'),
          "test('実測', () => expect(1).toBe(1)); test.skip('skip', () => {}); test.todo('todo');",
        );
        for (const missing of [false, true]) {
          const measured = await runMeasuredTest(
            `pnpm exec vitest run "./a.test.js"${missing ? ' "./missing.test.js"' : ''}`,
            dir,
            10000,
            async (cmd, cwd) => {
              const args = cmd
                .match(/"[^"]*"|[^\s]+/g)!
                .slice(4)
                .map((s) => s.replace(/"/g, ''));
              const res = spawnSync('node', [cli, 'run', ...args, '--globals', '--maxWorkers=1'], {
                cwd,
                encoding: 'utf8',
              });
              expect(res.status).toBe(0);
              const raw = readFileSync(cmd.match(/--outputFile.json="([^"]+)"/)![1], 'utf8');
              expect(parsePassedCount('vitest', raw), raw).toBe(1);
              return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
            },
          );
          expect(measured.passedCount).toBe(missing ? undefined : 1);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20000,
  );
});

describe('mergeChecks carries passedCount (task 1542)', () => {
  const part = (over: Record<string, unknown> = {}) => ({
    name: 'test' as const,
    ran: true,
    ok: true,
    errorCount: 0,
    details: '',
    ...over,
  });

  test('sums the passed counts of every ran part', async () => {
    const { mergeChecks } = await import('./automated-verifier');
    const merged = mergeChecks('test', [part({ passedCount: 4 }), part({ passedCount: 6 })]);
    expect(merged.passedCount).toBe(10);
  });

  test('one unmeasured ran part leaves the total unmeasured', async () => {
    const { mergeChecks } = await import('./automated-verifier');
    expect(mergeChecks('test', [part({ passedCount: 4 }), part()]).passedCount).toBeUndefined();
  });

  test('other check kinds never get a passedCount', async () => {
    const { mergeChecks } = await import('./automated-verifier');
    expect(mergeChecks('lint', [part({ passedCount: 4 })]).passedCount).toBeUndefined();
  });

  test('the failure verdict and error count are unchanged by the count', async () => {
    const { mergeChecks } = await import('./automated-verifier');
    const merged = mergeChecks('test', [
      part({ passedCount: 4 }),
      part({ ok: false, errorCount: 1, passedCount: 2, details: 'x failed' }),
    ]);
    expect([merged.ok, merged.errorCount, merged.passedCount]).toEqual([false, 1, 6]);
  });
});
