/**
 * watch-metrics-ci.test
 *
 * Time develop was red, how often it turned red and why (task 1651). gh is
 * injected; no real gh or database is used.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCiRedSummary, type CiMetricsDeps, type CiRunRow } from './watch-metrics-ci';
import { REQUIRED_WORKFLOWS, createGhCiDeps } from './watch-metrics-ci-gh';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * HOUR).toISOString();
const [LINT, TAURI] = REQUIRED_WORKFLOWS.map((w) => w.name) as [string, string];

let nextId = 1;
function run(sha: string, conclusion: string, hoursAgo: number, over: Partial<CiRunRow> = {}) {
  return {
    databaseId: nextId++,
    headSha: sha,
    displayTitle: `commit ${sha}`,
    conclusion,
    status: 'completed',
    createdAt: at(hoursAgo + 0.5),
    updatedAt: at(hoursAgo),
    attempt: 1,
    ...over,
  } satisfies CiRunRow;
}

const mergeTitle = (branch: string) => `Merge pull request #7 from owner/${branch}`;

function deps(
  lint: CiRunRow[] | null,
  tauri: CiRunRow[] | null = [run('base', 'success', 90)],
  over: Partial<CiMetricsDeps> = {},
): CiMetricsDeps {
  return {
    resolveRepo: async () => '/repo',
    listRuns: async (_cwd, workflow) => (workflow === LINT ? lint : tauri),
    viewAttempt: async () => null,
    commitPulls: async () => [],
    ...over,
  };
}

describe('loadCiRedSummary — red time', () => {
  it('unions the two workflows and clips to the windows', async () => {
    const result = await loadCiRedSummary(
      deps(
        [run('a', 'failure', 30), run('b', 'success', 20)],
        [run('c', 'timed_out', 26), run('d', 'success', 22)],
      ),
      NOW,
    );
    // Lint red 30h→20h ago covers Tauri's 26h→22h.
    expect(result.redMs).toEqual([4 * HOUR, 6 * HOUR, 0, 0]);
    expect(result.redCount).toEqual([0, 2, 0, 0]);
  });

  it('counts an unrecovered red up to now and ignores cancelled runs', async () => {
    const result = await loadCiRedSummary(
      deps([
        run('a', 'success', 10),
        run('b', 'failure', 3),
        run('c', 'cancelled', 2),
        run('d', 'failure', 1),
      ]),
      NOW,
    );
    expect(result.redMs[0]).toBe(3 * HOUR);
    expect(result.redCount[0]).toBe(1);
  });

  it('never makes a negative interval when completion order is reversed', async () => {
    const result = await loadCiRedSummary(
      deps([
        run('a', 'failure', 2, { createdAt: at(9) }),
        run('b', 'success', 5, { createdAt: at(8) }),
      ]),
      NOW,
    );
    expect(result.redMs[0]).toBe(0);
    expect(result.redCount[0]).toBe(0);
  });

  it('closes an open red at the first attempt that passed, not at the later rerun', async () => {
    const rerun = run('b', 'success', 1, { attempt: 2, createdAt: at(6) });
    const result = await loadCiRedSummary(
      deps([run('a', 'failure', 8), rerun], undefined, {
        viewAttempt: async () => ({ conclusion: 'success', updatedAt: at(5) }),
      }),
      NOW,
    );
    expect(result.redMs[0]).toBe(3 * HOUR);
  });

  it('counts one sha that turns both workflows red once', async () => {
    const result = await loadCiRedSummary(
      deps([run('x', 'failure', 3)], [run('x', 'failure', 2)]),
      NOW,
    );
    expect(result.redCount[0]).toBe(1);
    expect(result.causes.direct[0]).toBe(1);
  });
});

describe('loadCiRedSummary — causes', () => {
  const cause = async (title: string, over: Partial<CiMetricsDeps> = {}) =>
    (
      await loadCiRedSummary(
        deps([run('s', 'failure', 1, { displayTitle: title })], undefined, over),
        NOW,
      )
    ).causes;

  it('classifies a merge title by its branch', async () => {
    expect((await cause(mergeTitle('feature/t1646-add-task'))).agent[0]).toBe(1);
    expect((await cause(mergeTitle('bugfix/t9-x'))).agent[0]).toBe(1);
    expect((await cause(mergeTitle('feature/123-by-hand'))).supervisor[0]).toBe(1);
    expect((await cause(mergeTitle('dependabot/npm/x'))).unknown[0]).toBe(1);
    // gh cuts long titles; the task marker is still in front.
    expect((await cause(mergeTitle('feature/t1696-update-workf…'))).agent[0]).toBe(1);
  });

  it('asks for the pull requests of other commits', async () => {
    const pulls = async () => [{ merge_commit_sha: 's', head: { ref: 'chore/t5-y' } }];
    expect((await cause('squashed (#9)', { commitPulls: pulls })).agent[0]).toBe(1);
    expect((await cause('fix: direct', { commitPulls: async () => [] })).direct[0]).toBe(1);
    expect((await cause('x', { commitPulls: async () => null })).unknown[0]).toBe(1);
    const other = async () => [{ merge_commit_sha: 'zzz', head: { ref: 'chore/t5-y' } }];
    expect((await cause('x', { commitPulls: other })).unknown[0]).toBe(1);
    const throwing = async () => {
      throw new Error('gh down');
    };
    expect((await cause('x', { commitPulls: throwing })).unknown[0]).toBe(1);
  });

  it('calls a failure that passes on rerun of the same sha an environment one', async () => {
    const rerun = run('f', 'success', 1, { attempt: 2 });
    const result = await loadCiRedSummary(
      deps([run('base', 'success', 10), rerun], undefined, {
        viewAttempt: async () => ({ conclusion: 'failure', updatedAt: at(4) }),
      }),
      NOW,
    );
    expect(result.redCount[0]).toBe(1);
    expect(result.redMs[0]).toBe(3 * HOUR);
    expect(result.causes.environment[0]).toBe(1);
  });

  it('also treats another successful run of the same sha as environment', async () => {
    const result = await loadCiRedSummary(
      deps([run('f', 'failure', 3), run('f', 'success', 1)]),
      NOW,
    );
    expect(result.causes.environment[0]).toBe(1);
  });
});

describe('loadCiRedSummary — unavailable', () => {
  it('rejects when there is no repo, no answer or no run', async () => {
    const noRepo = deps([], [], { resolveRepo: async () => null });
    await expect(loadCiRedSummary(noRepo, NOW)).rejects.toThrow();
    await expect(loadCiRedSummary(deps(null), NOW)).rejects.toThrow();
    await expect(loadCiRedSummary(deps([]), NOW)).rejects.toThrow();
  });

  it('rejects when the first attempt of a rerun cannot be read', async () => {
    const rerun = run('f', 'success', 1, { attempt: 2 });
    await expect(loadCiRedSummary(deps([rerun]), NOW)).rejects.toThrow();
  });

  it('rejects a truncated list that does not reach back four days', async () => {
    const full = Array.from({ length: 300 }, (_, i) => run(`s${i}`, 'success', i / 10));
    await expect(loadCiRedSummary(deps(full), NOW)).rejects.toThrow();
    const reaching = [...full.slice(1), run('old', 'success', 100)];
    expect((await loadCiRedSummary(deps(reaching), NOW)).redCount[0]).toBe(0);
  });

  it('rejects after the deadline', async () => {
    const slow = deps([], [], { resolveRepo: () => new Promise<string>(() => {}) });
    await expect(loadCiRedSummary(slow, NOW, { deadlineMs: 5 })).rejects.toThrow('deadline');
  });
});

describe('gh access', () => {
  it('names the two required workflows exactly as their files do', () => {
    const dir = join(import.meta.dir, '../../../../.github/workflows');
    for (const w of REQUIRED_WORKFLOWS) {
      const first = readFileSync(join(dir, w.file), 'utf8').match(/^name:\s*(.+?)\s*$/m)?.[1];
      expect(first).toBe(w.name);
    }
    expect([LINT, TAURI]).toEqual(['Test and Lint', 'Build Tauri App']);
  });

  it('passes arguments as an array and returns null on failure', async () => {
    const calls: string[][] = [];
    const ok = createGhCiDeps(async (args) => {
      calls.push(args);
      return '[]';
    });
    expect(await ok.listRuns('/repo', 'Test and Lint')).toEqual([]);
    expect(calls[0]).toContain('Test and Lint');
    expect(calls[0]).toContain('develop');
    expect(calls[0]).toContain('push');
    const sha = 'a'.repeat(40);
    await ok.commitPulls('/repo', sha);
    expect(calls[1]).toEqual(['api', `repos/{owner}/{repo}/commits/${sha}/pulls`]);
    expect(await ok.commitPulls('/repo', 'x; rm -rf')).toBeNull();
    expect(calls).toHaveLength(2);
    await ok.viewAttempt('/repo', 7, 2);
    expect(calls[2]).toEqual([
      'run',
      'view',
      '7',
      '--attempt',
      '2',
      '--json',
      'conclusion,updatedAt',
    ]);

    const broken = createGhCiDeps(async () => {
      throw new Error('no gh');
    });
    expect(await broken.listRuns('/repo', 'Test and Lint')).toBeNull();
    expect(await broken.viewAttempt('/repo', 1, 1)).toBeNull();
    expect(await broken.commitPulls('/repo', sha)).toBeNull();
  });
});
