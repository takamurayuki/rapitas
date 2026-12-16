/**
 * dependency-pr-fix-task-job.test
 *
 * Drives the job entrance (runDependencyPrFixTaskJob and its scheduler wrapper)
 * with gh, the DB and the gate file replaced: a PR whose required check failed
 * files one complete task, a second run files nothing more, and gh or gate-file
 * failures file nothing and surface as a reason and an exception.
 */
import { describe, it, expect } from 'bun:test';
import {
  createGhFetchPullRequests,
  runDependencyPrFixTaskJob,
  runDependencyPrFixTaskJobHandler,
  type DependencyPrJobDeps,
  type StoredFixTask,
} from './dependency-pr-fix-task-job';
import type { CreateTaskInput } from '../task/task-mutation.types';

const rollup = (conclusion: string, status = 'COMPLETED') => [
  { __typename: 'CheckRun', name: 'Lint Code', status, conclusion },
  { __typename: 'CheckRun', name: 'Check Frontend', status: 'COMPLETED', conclusion: 'SUCCESS' },
];
const ghPr = (
  number: number,
  conclusion = 'FAILURE',
  title = 'Bump zod from 3.22.0 to 3.23.0',
) => ({
  number,
  title,
  url: `https://github.com/owner/repo/pull/${number}`,
  statusCheckRollup: rollup(conclusion),
});

interface Setup {
  deps: DependencyPrJobDeps;
  created: CreateTaskInput[];
  cancelled: number[];
  stored: StoredFixTask[];
}

function setup(prs: unknown, over: Partial<DependencyPrJobDeps> = {}): Setup {
  const created: CreateTaskInput[] = [];
  const cancelled: number[] = [];
  const stored: StoredFixTask[] = [];
  const deps: DependencyPrJobDeps = {
    resolveRepo: async () => 'owner/repo',
    listEnabledThemes: async () => [{ id: 7, workingDirectory: '/w' }],
    fetchPullRequests: async () => prs,
    loadBlockingChecks: async () => ({
      blocking: ['Lint Code', 'Check Frontend'],
      required: ['Lint Code', 'Check Frontend'],
    }),
    // Shared in-memory store so a second run sees what the first run filed.
    listFixTasks: async () => stored,
    createTask: async (input) => {
      stored.push({
        id: 100 + stored.length,
        description: input.description ?? null,
        status: 'todo',
        workflowStatus: null,
      });
      created.push(input);
      return {};
    },
    getFixTask: async (id) => stored.find((t) => t.id === id) ?? null,
    cancelTask: async (id) => {
      cancelled.push(id);
      const t = stored.find((s) => s.id === id);
      if (t) t.status = 'cancelled';
      return true;
    },
    ...over,
  };
  return { deps, created, cancelled, stored };
}

describe('入口: 失敗確定の PR から 1 件起票される', () => {
  it('files one task for a PR whose required check failed', async () => {
    const { deps, created } = setup([ghPr(2107)]);
    const result = await runDependencyPrFixTaskJob(deps);
    expect(result).toMatchObject({ filed: 1, cancelled: 0, failure: null });
    expect(created).toHaveLength(1);
    expect(created[0].themeId).toBe(7);
    expect(created[0].description).toContain('PR: https://github.com/owner/repo/pull/2107');
    expect(created[0].description).toContain('- Lint Code');
    expect(created[0].description).toContain('gh run view');
  });

  it('入口: 起票されたタスクの goals / constraints / acceptanceCriteria が空でない', async () => {
    const { deps, created } = setup([ghPr(2107)]);
    await runDependencyPrFixTaskJob(deps);
    expect(created[0].goals?.length).toBeGreaterThan(0);
    expect(created[0].constraints?.length).toBeGreaterThan(0);
    expect(created[0].acceptanceCriteria?.length).toBeGreaterThan(0);
    expect(created[0].title).toContain('#2107');
  });

  it('files nothing while a check is still running', async () => {
    const running = { ...ghPr(1), statusCheckRollup: rollup('', 'IN_PROGRESS') };
    const { deps, created } = setup([running]);
    const result = await runDependencyPrFixTaskJob(deps);
    expect(created).toHaveLength(0);
    expect(result.skipped).toEqual([{ key: 'pr-1', reason: 'checks_running' }]);
  });

  it('keeps major_update in the result and files nothing', async () => {
    const { deps, created } = setup([ghPr(1, 'FAILURE', 'Bump react from 18.0.0 to 19.0.0')]);
    const result = await runDependencyPrFixTaskJob(deps);
    expect(created).toHaveLength(0);
    expect(result.skipped).toEqual([{ key: 'pr-1', reason: 'major_update' }]);
  });
});

describe('入口: 2 回続けて実行しても 1 件のまま', () => {
  it('the second run files nothing and the store holds one task', async () => {
    const { deps, created, stored } = setup([ghPr(2107)]);
    const first = await runDependencyPrFixTaskJob(deps);
    const second = await runDependencyPrFixTaskJob(deps);
    expect(first.filed).toBe(1);
    expect(second.filed).toBe(0);
    expect(second.skipped).toEqual([{ key: 'pr-2107', reason: 'already_filed' }]);
    expect(created).toHaveLength(1);
    expect(stored).toHaveLength(1);
  });

  it('一部起票後の再実行で残りだけ起票される', async () => {
    let calls = 0;
    const s = setup([ghPr(1), ghPr(2)]);
    const inner = s.deps.createTask;
    s.deps.createTask = async (input) => {
      calls += 1;
      if (calls === 1) throw new Error('db busy');
      return inner(input);
    };
    const first = await runDependencyPrFixTaskJob(s.deps);
    expect(first.filed).toBe(1);
    expect(first.skipped).toContainEqual({ key: 'pr-1', reason: 'create_failed' });
    const second = await runDependencyPrFixTaskJob(s.deps);
    expect(second.filed).toBe(1);
    expect(s.stored).toHaveLength(2);
  });
});

describe('入口: 閉じた PR の未着手タスクを取り消す', () => {
  const marker = '<!-- dependency-pr-fix-key: pr-50 -->';
  it('cancels an unstarted task whose PR is gone', async () => {
    const s = setup([]);
    s.stored.push({ id: 9, description: marker, status: 'todo', workflowStatus: 'draft' });
    const result = await runDependencyPrFixTaskJob(s.deps);
    expect(result.cancelled).toBe(1);
    expect(s.cancelled).toEqual([9]);
  });
  it('取り消し直前に draft でなければ取り消さない', async () => {
    const s = setup([]);
    s.stored.push({ id: 9, description: marker, status: 'todo', workflowStatus: 'draft' });
    const list = s.deps.listFixTasks;
    s.deps.listFixTasks = async () => {
      const rows = (await list()).map((t) => ({ ...t }));
      // The task is picked up between the list and the cancel.
      s.stored[0].workflowStatus = 'research_done';
      return rows;
    };
    const result = await runDependencyPrFixTaskJob(s.deps);
    expect(result.cancelled).toBe(0);
    expect(s.cancelled).toEqual([]);
  });
});

describe('入口: 想定外の応答では起票せず failure を返しハンドラが throw する', () => {
  for (const [label, raw] of [
    ['empty object', {}],
    ['null', null],
    ['no rollup', [{ number: 1, title: 't', url: 'u' }]],
  ] as [string, unknown][]) {
    it(`${label}: failure, nothing filed, handler throws`, async () => {
      const { deps, created } = setup(raw);
      const result = await runDependencyPrFixTaskJob(deps);
      expect(result.failure).not.toBeNull();
      expect(result.filed).toBe(0);
      await expect(runDependencyPrFixTaskJobHandler(deps)).rejects.toThrow(
        'dependency_pr_fix_tasks failed',
      );
      expect(created).toHaveLength(0);
    });
  }

  it('gh failure is a failure, not zero filed', async () => {
    const { deps } = setup([], {
      fetchPullRequests: async () => {
        throw new Error('gh: not logged in');
      },
    });
    const result = await runDependencyPrFixTaskJob(deps);
    expect(result.failure).toContain('gh: not logged in');
  });

  it('an unreadable gate file fails the run', async () => {
    const { deps, created } = setup([ghPr(1)], {
      loadBlockingChecks: async () => {
        throw new Error('no quality-gates.json');
      },
    });
    const result = await runDependencyPrFixTaskJob(deps);
    expect(result.failure).toContain('quality gates');
    expect(created).toHaveLength(0);
  });

  it('a failed task lookup fails the run instead of refiling', async () => {
    const { deps, created } = setup([ghPr(1)], {
      listFixTasks: async () => {
        throw new Error('db down');
      },
    });
    expect((await runDependencyPrFixTaskJob(deps)).failure).toContain('lookup failed');
    expect(created).toHaveLength(0);
  });

  it('a full page of PRs is treated as possibly truncated', async () => {
    const many = Array.from({ length: 100 }, (_, i) => ghPr(i + 1, 'SUCCESS'));
    const { deps } = setup(many);
    expect((await runDependencyPrFixTaskJob(deps)).failure).toContain('truncated');
  });

  it('an empty PR list is zero filed, not a failure', async () => {
    const { deps } = setup([]);
    expect(await runDependencyPrFixTaskJobHandler(deps)).toBe(0);
  });

  it('files nothing without an enabled theme on the repo', async () => {
    const { deps, created } = setup([ghPr(1)], { listEnabledThemes: async () => [] });
    const result = await runDependencyPrFixTaskJob(deps);
    expect(created).toHaveLength(0);
    expect(result.skipped).toEqual([{ key: '*', reason: 'no_enabled_theme' }]);
  });
});

describe('createGhFetchPullRequests', () => {
  it('asks gh for open Dependabot PRs of the repo and parses stdout', async () => {
    let args: string[] = [];
    const fetch = createGhFetchPullRequests(async (a) => {
      args = a;
      return '[]';
    });
    expect(await fetch('owner/repo')).toEqual([]);
    expect(args).toContain('app/dependabot');
    expect(args).toContain('owner/repo');
  });
  it('throws on stdout that is not JSON', async () => {
    const fetch = createGhFetchPullRequests(async () => 'not json');
    await expect(fetch('owner/repo')).rejects.toThrow();
  });
});

describe('入口: 本番ハンドラ runDependencyPrFixTaskJobHandler', () => {
  it('files one complete task and returns the filed count', async () => {
    const { deps, created } = setup([ghPr(2107)]);
    expect(await runDependencyPrFixTaskJobHandler(deps)).toBe(1);
    expect(created).toHaveLength(1);
    expect(created[0].goals?.length).toBeGreaterThan(0);
    expect(created[0].constraints?.length).toBeGreaterThan(0);
    expect(created[0].acceptanceCriteria?.length).toBeGreaterThan(0);
  });

  it('called twice in a row it leaves one task', async () => {
    const { deps, created, stored } = setup([ghPr(2107)]);
    expect(await runDependencyPrFixTaskJobHandler(deps)).toBe(1);
    expect(await runDependencyPrFixTaskJobHandler(deps)).toBe(0);
    expect(created).toHaveLength(1);
    expect(stored).toHaveLength(1);
  });

  it('a task filed by a concurrent run after the first read is not filed twice', async () => {
    const s = setup([ghPr(2107)]);
    const list = s.deps.listFixTasks;
    let reads = 0;
    s.deps.listFixTasks = async () => {
      reads += 1;
      const rows = (await list()).map((t) => ({ ...t }));
      // Another run files the PR right after our first read.
      if (reads === 1) {
        s.stored.push({
          id: 77,
          description: '<!-- dependency-pr-fix-key: pr-2107 -->',
          status: 'todo',
          workflowStatus: null,
        });
      }
      return rows;
    };
    expect(await runDependencyPrFixTaskJobHandler(s.deps)).toBe(0);
    expect(s.created).toHaveLength(0);
  });
});

describe('入口: 取り消しの失敗と競合', () => {
  const m = (n: number) => `<!-- dependency-pr-fix-key: pr-${n} -->`;
  it('a failed cancel keeps its slot, so the cap of two still holds', async () => {
    const s = setup([ghPr(3)], {
      cancelTask: async () => {
        throw new Error('db busy');
      },
    });
    s.stored.push(
      { id: 1, description: m(1), status: 'todo', workflowStatus: 'draft' },
      { id: 2, description: m(2), status: 'todo', workflowStatus: 'draft' },
    );
    const result = await runDependencyPrFixTaskJob(s.deps);
    expect(result.cancelled).toBe(0);
    expect(result.filed).toBe(0);
    expect(s.created).toHaveLength(0);
  });

  it('a cancel refused because the task started is not counted as cancelled', async () => {
    const s = setup([], { cancelTask: async () => false });
    s.stored.push({ id: 1, description: m(1), status: 'todo', workflowStatus: 'draft' });
    expect((await runDependencyPrFixTaskJob(s.deps)).cancelled).toBe(0);
  });
});

describe('入口: 必須検査が未報告の PR', () => {
  it('does not file while a required check has not reported', async () => {
    const partial = {
      ...ghPr(1),
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'Lint Code', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
    };
    const { deps, created } = setup([partial]);
    const result = await runDependencyPrFixTaskJob(deps);
    expect(created).toHaveLength(0);
    expect(result.skipped).toEqual([{ key: 'pr-1', reason: 'checks_running' }]);
  });
});

describe('入口: 起票タスクは依存の版を動かす直し方を禁じる', () => {
  // Each row is a fix the task must rule out; every one needs a constraint that names it.
  const forbidden: [string, RegExp][] = [
    ['版を変えずコード側を直す', /版は変えず.*コード側/],
    ['更新前の版へ戻さない', /更新前の版へ戻さない/],
    ['別の版へ変えて避けない', /別の版へ変えて/],
  ];
  for (const [label, re] of forbidden) {
    it(label, async () => {
      const { deps, created } = setup([ghPr(2107)]);
      await runDependencyPrFixTaskJobHandler(deps);
      expect((created[0].constraints ?? []).some((c) => re.test(c))).toBe(true);
    });
  }

  it('the acceptance criteria require the bumped version to stay', async () => {
    const { deps, created } = setup([ghPr(2107)]);
    await runDependencyPrFixTaskJobHandler(deps);
    expect((created[0].acceptanceCriteria ?? []).some((c) => /版.*変えず/.test(c))).toBe(true);
  });
});

describe('入口: 起票先テーマは 1926 と同じ共通部品で選ぶ', () => {
  const themes = [
    { id: 9, workingDirectory: '/nine' },
    { id: 4, workingDirectory: '/four' },
    { id: 2, workingDirectory: '/other' },
  ];
  const repoOf: Record<string, string> = {
    '/nine': 'owner/repo',
    '/four': 'Owner/Repo',
    '/other': 'owner/elsewhere',
  };
  const over = {
    listEnabledThemes: async () => themes,
    resolveRepo: async (dir?: string) => (dir ? (repoOf[dir] ?? null) : 'owner/repo'),
  };
  it('files into the smallest theme on the repo, ignoring case, like 1926', async () => {
    const { deps, created } = setup([ghPr(2107)], over);
    await runDependencyPrFixTaskJobHandler(deps);
    expect(created[0].themeId).toBe(4);
  });
  it('a theme on another repo is never chosen', async () => {
    const { deps, created } = setup([ghPr(2107)], {
      ...over,
      listEnabledThemes: async () => [themes[2]],
    });
    await runDependencyPrFixTaskJob(deps);
    expect(created).toHaveLength(0);
  });
});

describe('入口: テーマのリポジトリ解決の失敗', () => {
  const themes = [
    { id: 2, workingDirectory: '/bad' },
    { id: 4, workingDirectory: '/good' },
  ];
  const resolve = (failOn: string[]) => async (dir?: string) => {
    if (dir && failOn.includes(dir)) throw new Error('gh timed out');
    return 'owner/repo';
  };
  it('first theme fails and a later one matches: files there and reports the failure', async () => {
    const { deps, created } = setup([ghPr(2107)], {
      listEnabledThemes: async () => themes,
      resolveRepo: resolve(['/bad']),
    });
    const result = await runDependencyPrFixTaskJob(deps);
    expect(result.failure).toBeNull();
    expect(created[0].themeId).toBe(4);
    expect(result.themeFailures).toEqual([{ themeId: 2, reason: 'gh timed out' }]);
  });
  it('every theme fails: failure with every reason, not no_enabled_theme', async () => {
    const { deps, created } = setup([ghPr(2107)], {
      listEnabledThemes: async () => themes,
      resolveRepo: resolve(['/bad', '/good']),
    });
    const result = await runDependencyPrFixTaskJob(deps);
    expect(result.failure).toContain('theme 2: gh timed out');
    expect(result.failure).toContain('theme 4: gh timed out');
    expect(result.skipped).toEqual([]);
    expect(created).toHaveLength(0);
    await expect(runDependencyPrFixTaskJobHandler(deps)).rejects.toThrow('gh timed out');
  });
  it('a failing theme and no match elsewhere: failure, not a guess of no theme', async () => {
    const { deps } = setup([ghPr(2107)], {
      listEnabledThemes: async () => themes,
      resolveRepo: async (dir) => {
        if (dir === '/bad') throw new Error('gh timed out');
        return dir ? 'owner/elsewhere' : 'owner/repo';
      },
    });
    expect((await runDependencyPrFixTaskJob(deps)).failure).toContain('theme 2');
  });
  it('no failure and no match: no_enabled_theme, no failure', async () => {
    const { deps } = setup([ghPr(2107)], {
      listEnabledThemes: async () => [themes[1]],
      resolveRepo: async (dir) => (dir ? 'owner/elsewhere' : 'owner/repo'),
    });
    const result = await runDependencyPrFixTaskJob(deps);
    expect(result.failure).toBeNull();
    expect(result.skipped).toEqual([{ key: '*', reason: 'no_enabled_theme' }]);
  });
});
