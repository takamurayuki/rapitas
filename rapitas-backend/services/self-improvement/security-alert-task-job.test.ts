/**
 * security-alert-task-job.test
 *
 * Drives the job entrance (runSecurityAlertTaskJob and its scheduler wrapper)
 * with gh and the DB replaced: an open critical alert files one complete
 * task, gh failures file nothing and surface as a reason and an exception.
 */
import { describe, it, expect } from 'bun:test';
import {
  runSecurityAlertTaskJob,
  runSecurityAlertTaskJobHandler,
  createGhFetchAlerts,
  type SecurityAlertJobDeps,
} from './security-alert-task-job';
import { formatMarker } from './security-alert-tasks';
import type { CreateTaskInput } from '../task/task-mutation.types';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-16T00:00:00.000Z');
const iso = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY).toISOString();

const codeAlert = (over: Record<string, unknown> = {}) => ({
  number: 1,
  created_at: iso(26),
  rule: { id: 'js/xss', security_severity_level: 'critical' },
  most_recent_instance: { location: { path: 'src/a.ts', start_line: 10 } },
  ...over,
});

const depAlert = () => ({
  number: 9,
  created_at: iso(40),
  dependency: { package: { name: 'lodash' }, manifest_path: 'pnpm-lock.yaml' },
  security_advisory: { severity: 'high' },
  security_vulnerability: { first_patched_version: { identifier: '4.17.21' } },
});

interface Setup {
  deps: SecurityAlertJobDeps;
  created: CreateTaskInput[];
}

function setup(
  over: Partial<SecurityAlertJobDeps> = {},
  alerts: { code?: unknown; dependabot?: unknown } = {},
): Setup {
  const created: CreateTaskInput[] = [];
  const deps: SecurityAlertJobDeps = {
    now: () => NOW,
    resolveRepo: async () => 'owner/repo',
    listEnabledThemes: async () => [{ id: 7, workingDirectory: '/w' }],
    fetchAlerts: async (_repo, source) =>
      source === 'code-scanning' ? (alerts.code ?? [codeAlert()]) : (alerts.dependabot ?? []),
    listSecurityTasks: async () => [],
    createTask: async (input) => {
      created.push(input);
      return { id: 100 + created.length };
    },
    // Unreadable develop means "not fixed", so these tests file as if nothing landed yet.
    readDevelopFile: async () => {
      throw new Error('origin/develop is not available');
    },
    ...over,
  };
  return { deps, created };
}

describe('runSecurityAlertTaskJob', () => {
  it('files one task for overdue critical alert', async () => {
    const { deps, created } = setup();
    const result = await runSecurityAlertTaskJob(deps);
    expect(result.failure).toBeNull();
    expect(result.filed).toBe(1);
    expect(created).toHaveLength(1);
    const task = created[0];
    expect(task.themeId).toBe(7);
    expect(task.title.startsWith('[Security]')).toBe(true);
    expect(task.description?.split('\n')[0]).toBe(formatMarker('code-scanning:js/xss', 1));
    expect(task.description).toContain('src/a.ts:10');
  });

  it('payload has goals constraints criteria and Refs #1948', async () => {
    // Entered through the scheduler wrapper so the job's own buildSecurityTaskPayload call
    // is what produces the text checked here.
    const { deps, created } = setup();
    expect(await runSecurityAlertTaskJobHandler(deps)).toBe(1);
    const task = created[0];
    expect(task.goals?.length).toBeGreaterThan(0);
    expect(task.constraints?.length).toBeGreaterThan(0);
    expect(task.acceptanceCriteria?.length).toBeGreaterThan(0);
    const text = [
      task.description,
      ...(task.constraints ?? []),
      ...(task.acceptanceCriteria ?? []),
    ].join('\n');
    expect(text).toContain('Refs #1948');
    expect(text).not.toMatch(/Closes #1948/);
    expect((task.constraints ?? []).join('\n')).toContain('dismiss');
    // No install instruction belongs to code-scanning tasks.
    expect((task.constraints ?? []).join('\n')).not.toContain('install');
    expect((task.constraints ?? []).join('\n')).not.toContain('ロックファイル');
    expect(task.description?.split('\n')[2]).toBe(
      '開いているセキュリティの警告を直す。深刻度: critical。',
    );
    expect(task.description).not.toContain('過ぎた');
  });

  it('dependabot tasks forbid installing in the worktree and state the fix version', async () => {
    const { deps, created } = setup({}, { code: [], dependabot: [depAlert()] });
    await runSecurityAlertTaskJob(deps);
    expect(created).toHaveLength(1);
    expect(created[0].description).toContain('4.17.21');
    expect((created[0].constraints ?? []).join('\n')).toContain('install');
    expect((created[0].constraints ?? []).join('\n')).toContain('質問');
    expect((created[0].constraints ?? []).join('\n')).toContain(
      'https://registry.npmjs.org/<パッケージ>/<版>',
    );
    expect((created[0].constraints ?? []).join('\n')).toContain('何も書き換えず質問で止まる');
  });

  it('empty alerts files nothing', async () => {
    const { deps, created } = setup({}, { code: [], dependabot: [] });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.failure).toBeNull();
  });

  it('dedupes same key within one run', async () => {
    const { deps, created } = setup(
      {},
      { code: [codeAlert(), codeAlert({ number: 2 }), codeAlert({ number: 3 })] },
    );
    await runSecurityAlertTaskJob(deps);
    expect(created).toHaveLength(1);
  });

  it('skips when an open task with the same key exists', async () => {
    const { deps, created } = setup({
      listSecurityTasks: async () => [
        {
          description: `${formatMarker('code-scanning:js/xss', 1)}\nbody`,
          status: 'in_progress',
          completedAt: null,
          updatedAt: NOW,
        },
      ],
    });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.skipped).toEqual([{ key: 'code-scanning:js/xss', reason: 'open_task_exists' }]);
  });

  it('reissues a done task after 14 days with generation 2', async () => {
    const { deps, created } = setup({
      listSecurityTasks: async () => [
        {
          description: formatMarker('code-scanning:js/xss', 1),
          status: 'done',
          completedAt: new Date(NOW.getTime() - 15 * DAY),
          updatedAt: NOW,
        },
      ],
    });
    await runSecurityAlertTaskJob(deps);
    expect(created[0].description?.split('\n')[0]).toBe(formatMarker('code-scanning:js/xss', 2));
  });

  it('no enabled theme files nothing', async () => {
    const { deps, created } = setup({ listEnabledThemes: async () => [] });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.failure).toBeNull();
    expect(result.skipped.map((s) => s.reason)).toEqual(['no_enabled_theme']);
  });

  it('picks smallest theme id among themes of the repo', async () => {
    const { deps, created } = setup({
      listEnabledThemes: async () => [
        { id: 9, workingDirectory: '/a' },
        { id: 3, workingDirectory: '/b' },
        { id: 1, workingDirectory: '/other' },
      ],
      resolveRepo: async (dir) => (dir === '/other' ? 'owner/else' : 'owner/repo'),
    });
    await runSecurityAlertTaskJob(deps);
    expect(created[0].themeId).toBe(3);
  });

  it('a theme whose repo cannot be resolved is skipped when another theme matches (as before)', async () => {
    const { deps, created } = setup({
      listEnabledThemes: async () => [
        { id: 1, workingDirectory: '/bad' },
        { id: 3, workingDirectory: '/b' },
      ],
      resolveRepo: async (dir) => {
        if (dir === '/bad') throw new Error('gh timed out');
        return 'owner/repo';
      },
    });
    const result = await runSecurityAlertTaskJob(deps);
    expect(result.failure).toBeNull();
    expect(created[0].themeId).toBe(3);
    expect(result.themeFailures).toEqual([{ themeId: 1, reason: 'gh timed out' }]);
  });

  it('every theme failing to resolve fails the run with the reasons', async () => {
    const { deps, created } = setup({
      resolveRepo: async (dir) => {
        if (dir) throw new Error('gh timed out');
        return 'owner/repo';
      },
    });
    const result = await runSecurityAlertTaskJob(deps);
    expect(result.failure).toContain('gh timed out');
    expect(created).toHaveLength(0);
  });

  it('keeps going when one createTask fails and reports it', async () => {
    let calls = 0;
    const { deps } = setup(
      {
        createTask: async () => {
          calls += 1;
          throw new Error('db down');
        },
      },
      { code: [codeAlert()] },
    );
    const result = await runSecurityAlertTaskJob(deps);
    expect(calls).toBe(1);
    expect(result.filed).toBe(0);
    expect(result.skipped).toEqual([{ key: 'code-scanning:js/xss', reason: 'create_failed' }]);
  });
});

describe('failure is not zero', () => {
  it('gh failure yields no filing and failure reason', async () => {
    const { deps, created } = setup({
      fetchAlerts: async () => {
        throw new Error('HTTP 403: Resource not accessible');
      },
    });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.filed).toBe(0);
    expect(result.failure).toContain('403');
  });

  it('one unreadable source blocks filing from the readable one', async () => {
    const { deps, created } = setup({
      fetchAlerts: async (_repo, source) => {
        if (source === 'dependabot') throw new Error('HTTP 403');
        return [codeAlert()];
      },
    });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.failure).toContain('dependabot');
  });

  it('an unexpected response shape is a failure', async () => {
    const { deps, created } = setup({}, { code: { message: 'Not Found' } });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.failure).toContain('code-scanning');
  });

  it('an unresolvable repo is a failure', async () => {
    const { deps, created } = setup({ resolveRepo: async () => null });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.failure).toBeTruthy();
  });

  it('a failing lookup of existing tasks files nothing', async () => {
    const { deps, created } = setup({
      listSecurityTasks: async () => {
        throw new Error('db locked');
      },
    });
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(result.failure).toContain('db locked');
  });

  it('handler wrapper throws on gh failure', async () => {
    const { deps } = setup({
      fetchAlerts: async () => {
        throw new Error('gh exploded');
      },
    });
    await expect(runSecurityAlertTaskJobHandler(deps)).rejects.toThrow('gh exploded');
  });

  it('handler wrapper returns the filed count on success', async () => {
    const { deps } = setup();
    expect(await runSecurityAlertTaskJobHandler(deps)).toBe(1);
  });
});

describe('real gh output path', () => {
  it('a gh reply that is not an array of pages is a failure, not zero alerts', async () => {
    for (const out of ['{}', '', '{"message":"Not Found"}']) {
      const { deps, created } = setup({ fetchAlerts: createGhFetchAlerts(async () => out) });
      const result = await runSecurityAlertTaskJob(deps);
      expect(created).toEqual([]);
      expect(result.failure).toBeTruthy();
    }
  });

  it('merges paginated gh pages and files from them', async () => {
    const page1 = JSON.stringify([codeAlert()]);
    const page2 = JSON.stringify([codeAlert({ number: 2 })]);
    const run = async (args: string[]) =>
      args.some((a) => a.includes('/code-scanning/')) ? `${page1}\n${page2}\n` : '[]';
    const { deps, created } = setup({ fetchAlerts: createGhFetchAlerts(run) });
    const result = await runSecurityAlertTaskJob(deps);
    expect(result.failure).toBeNull();
    expect(created).toHaveLength(1);
    expect(created[0].description).toContain('警告番号: 1, 2');
  });
});

describe('boundaries', () => {
  it('picks smallest theme id even when there are more than 20 themes', async () => {
    const themes = Array.from({ length: 25 }, (_, i) => ({
      id: 25 - i,
      workingDirectory: `/w${25 - i}`,
    }));
    const { deps, created } = setup({ listEnabledThemes: async () => themes });
    await runSecurityAlertTaskJob(deps);
    expect(created[0].themeId).toBe(1);
  });

  it('lists every location, even beyond 30', async () => {
    const many = Array.from({ length: 35 }, (_, i) =>
      codeAlert({
        number: i + 1,
        most_recent_instance: { location: { path: `src/f${i}.ts`, start_line: 1 } },
      }),
    );
    const { deps, created } = setup({}, { code: many });
    await runSecurityAlertTaskJob(deps);
    for (let i = 0; i < 35; i++) expect(created[0].description).toContain(`src/f${i}.ts:1`);
  });
});

describe('alerts are filed without waiting for their age limit', () => {
  const code = (id: string, severity: string, daysAgo: number, number = 1) =>
    codeAlert({
      number,
      created_at: iso(daysAgo),
      rule: { id, security_severity_level: severity },
    });
  const dep = (name: string, severity: string, daysAgo: number, number = 9) => ({
    ...depAlert(),
    number,
    created_at: iso(daysAgo),
    dependency: { package: { name }, manifest_path: 'pnpm-lock.yaml' },
    security_advisory: { severity },
  });

  async function fileOne(alerts: { code?: unknown; dependabot?: unknown }) {
    const { deps, created } = setup({}, { code: [], dependabot: [], ...alerts });
    const result = await runSecurityAlertTaskJob(deps);
    expect(result).toMatchObject({ filed: 1, skipped: [], failure: null });
    return created[0];
  }

  it('scene 1: files a same-day critical dependabot alert', async () => {
    const task = await fileOne({ dependabot: [dep('vite', 'critical', 0)] });
    expect(task.description).toContain('dependabot:vite@pnpm-lock.yaml');
  });

  it('scene 2: files a one-day-old high code-scanning alert', async () => {
    const task = await fileOne({ code: [code('js/a', 'high', 1)] });
    expect(task.description).toContain('code-scanning:js/a');
  });

  it('scene 3: files a one-day-old medium dependabot alert', async () => {
    const task = await fileOne({ dependabot: [dep('lodash', 'medium', 1)] });
    expect(task.description).toContain('dependabot:lodash@pnpm-lock.yaml');
  });

  it('scene 4: files a one-day-old low code-scanning alert', async () => {
    const task = await fileOne({ code: [code('js/b', 'low', 1)] });
    expect(task.description).toContain('code-scanning:js/b');
  });

  it('scene 5: files critical and two highs, caps medium and low', async () => {
    const { deps, created } = setup(
      {},
      {
        code: [code('js/low', 'low', 1), code('js/high', 'high', 1, 2)],
        dependabot: [
          dep('medium-pkg', 'medium', 1, 3),
          dep('crit-pkg', 'critical', 0, 4),
          dep('high-pkg', 'high', 0, 5),
        ],
      },
    );
    const result = await runSecurityAlertTaskJob(deps);
    expect(created.map((t) => t.description?.split('\n')[0])).toEqual([
      formatMarker('dependabot:crit-pkg@pnpm-lock.yaml', 1),
      formatMarker('code-scanning:js/high', 1),
      formatMarker('dependabot:high-pkg@pnpm-lock.yaml', 1),
    ]);
    expect(result.skipped).toEqual([
      { key: 'dependabot:medium-pkg@pnpm-lock.yaml', reason: 'open_cap_reached' },
      { key: 'code-scanning:js/low', reason: 'open_cap_reached' },
    ]);
  });

  it('handler files a zero-day critical alert', async () => {
    const { deps, created } = setup({}, { code: [], dependabot: [dep('vite', 'critical', 0)] });
    expect(await runSecurityAlertTaskJobHandler(deps)).toBe(1);
    expect(created).toHaveLength(1);
  });
});
