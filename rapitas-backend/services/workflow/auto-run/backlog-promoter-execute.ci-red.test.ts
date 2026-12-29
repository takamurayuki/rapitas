/**
 * backlog-promoter-execute.ci-red.test
 *
 * The production promotion entry re-reads the latest completed CI run before it
 * turns a red-CI concern into a task. Only the DB, gh (child_process) and the
 * backlog lists are replaced.
 */
import { createHash } from 'node:crypto';
import * as childProcess from 'node:child_process';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const JOB = 'Full Suite (Advisory)';
const FILED_BODY =
  '起票時の本文\n\n失敗したテスト名:\n```\nold test A\n```\n実行ログ: https://example.invalid/runs/100';

const freshConcern = () => ({
  id: 501,
  title: `[CI赤] rapitas/develop: Test and Lint / ${JOB} (advisory) が失敗しています`,
  detail: FILED_BODY,
  severity: 'high',
  location: null,
  source: 'ci_watch',
  status: 'open',
  originTaskId: null,
  themeId: 1,
  createdAt: new Date('2026-12-21T11:20:00Z'),
});
let concern = freshConcern();

let jobConclusion = 'failure';
let failedTests: string[] = [];
let ghFails = false;
let dismissedDuringGh = false;
const realExecFile = childProcess.execFile;
mock.module('node:child_process', () => ({
  ...childProcess,
  execFile: (file: string, args: string[], options: unknown, cb: unknown) => {
    if (!/gh(\.exe)?"?$/i.test(file)) {
      return (realExecFile as (...a: unknown[]) => unknown)(file, args, options, cb);
    }
    ghCalls.push(args);
    if (dismissedDuringGh) concern.status = 'dismissed';
    const done = cb as (e: Error | null, out?: unknown) => void;
    if (ghFails) return void done(new Error('gh unavailable'));
    let stdout: string;
    if (args[1] === 'list') {
      stdout = JSON.stringify([
        {
          databaseId: 200,
          workflowName: 'Test and Lint',
          status: 'completed',
          conclusion: 'success',
        },
      ]);
    } else if (args.includes('--log-failed')) {
      stdout = failedTests.map((n) => `${JOB}\tstep\t2026-12-23T00:00:00Z (fail) ${n}`).join('\n');
    } else {
      stdout = JSON.stringify({
        url: 'https://example.invalid/runs/200',
        jobs: [{ name: JOB, conclusion: jobConclusion, steps: [] }],
      });
    }
    done(null, { stdout, stderr: '' });
  },
}));

let writtenContent: string | null = null;
let closedBeforeWrite = false;
mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    knowledgeEntry: {
      findUnique: async () => ({ validationStatus: null, tags: '[]', contentHash: filedHash }),
      updateMany: async (args: { where: { sourceId?: string }; data: { content?: string } }) => {
        if (args.where.sourceId !== 'open' || closedBeforeWrite) return { count: 0 };
        writtenContent = args.data.content ?? writtenContent;
        return { count: 1 };
      },
    },
    theme: { findUnique: async () => ({ name: 'rapitas', workingDirectory: 'C:/repo' }) },
    task: { update: async () => ({}), findUnique: async () => ({ status: 'done' }) },
  },
}));

const convertConcernToTask = mock(async () => 9001 as number | null);
const markConcernResolved = mock(async () => true);
let filedTitle = '';
let filedHash = '';
let ghCalls: string[][] = [];
const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
// Spread the real exports: modules further down the graph import others of them.
const realBacklog = await import('../../memory/concern-backlog-service');
mock.module('../../memory/concern-backlog-service', () => ({
  ...realBacklog,
  listConcerns: async (q: { severity?: unknown }) =>
    q.severity ? { concerns: [], total: 0 } : { concerns: [concern], total: 1 },
  getConcern: async () => ({ ...concern }),
  convertConcernToTask,
  markConcernResolved,
  submitConcern: async (input: { title: string; dedupKey: string }) => {
    filedTitle = input.title;
    filedHash = createHash('sha256').update(`concern-dedup:${input.dedupKey}`).digest('hex');
    return {};
  },
}));
const realIdeas = await import('../../memory/idea-box-service');
mock.module('../../memory/idea-box-service', () => ({
  ...realIdeas,
  listIdeas: async () => ({ ideas: [], total: 0 }),
}));
const realNoChange = await import('../../memory/concern-no-change');
mock.module('../../memory/concern-no-change', () => ({
  ...realNoChange,
  retireNoChangeDuplicates: async () => {},
}));
const realEligibility = await import('./backlog-promoter-eligibility');
mock.module('./backlog-promoter-eligibility', () => ({
  ...realEligibility,
  resolveLimit: async () => 1,
  countOutstandingAutoCreated: async () => 0,
}));
const realBandit = await import('./backlog-bandit');
mock.module('./backlog-bandit', () => ({
  ...realBandit,
  getBacklogArmStats: async () => ({
    concern: { pulls: 0, rewardSum: 0 },
    idea: { pulls: 0, rewardSum: 0 },
  }),
}));
const realDiversity = await import('./idea-promotion-diversity');
mock.module('./idea-promotion-diversity', () => ({
  ...realDiversity,
  getRecentIdeaTaskTitles: async () => [],
}));
mock.module('../../observability', () => ({
  logCycleEvent: (name: string, payload: Record<string, unknown>) => {
    events.push({ name, payload });
  },
}));
mock.module('../../decision-ledger', () => ({ recordFilingDecision: async () => {} }));

const { promoteBacklogForTheme } = await import('./backlog-promoter-execute');
const { fileJobConcern, fileWorkflowConcern } =
  await import('../../self-improvement/ci-green-keeper-filing');
const THEME = { id: 1, name: 'rapitas' };

describe('promoteBacklogForTheme and red-CI concerns', () => {
  beforeEach(async () => {
    convertConcernToTask.mockClear();
    markConcernResolved.mockClear();
    events.length = 0;
    concern = freshConcern();
    jobConclusion = 'failure';
    failedTests = ['old test A'];
    ghFails = false;
    dismissedDuringGh = false;
    writtenContent = null;
    closedBeforeWrite = false;
    await fileJobConcern(THEME, 'develop', 'Test and Lint', { name: JOB }, FILED_BODY);
    concern.title = filedTitle;
    ghCalls = [];
  });

  test('場面1: 増えた失敗と最新の run の id で起票する', async () => {
    failedTests = ['old test A', ...Array.from({ length: 11 }, (_, i) => `new test ${i}`)];
    expect(await promoteBacklogForTheme(1)).toBe(1);
    for (const name of failedTests) expect(writtenContent).toContain(name);
    expect(writtenContent).toContain('run: 200');
  });

  test('場面2: 失敗が同じなら今までどおり起票し run の id を最新にする', async () => {
    expect(await promoteBacklogForTheme(1)).toBe(1);
    expect(convertConcernToTask).toHaveBeenCalledTimes(1);
    expect(writtenContent).toContain('old test A');
    expect(writtenContent).toContain('run: 200');
  });

  test('書き込みの直前に閉じられた懸念は起票しない', async () => {
    closedBeforeWrite = true;
    expect(await promoteBacklogForTheme(1)).toBe(0);
    expect(convertConcernToTask).not.toHaveBeenCalled();
  });

  test('場面3: 緑なら起票せず解消してサイクルログに残す', async () => {
    jobConclusion = 'success';
    expect(await promoteBacklogForTheme(1)).toBe(0);
    expect(convertConcernToTask).not.toHaveBeenCalled();
    expect(markConcernResolved).toHaveBeenCalledWith(501, true);
    const event = events.find((e) => e.name === 'backlog.concern_stale_resolved');
    expect(String(event?.payload.msg)).toContain('CI で解消: run 200');
  });

  test('起票した workflow 単位の懸念も緑なら起票しない', async () => {
    await fileWorkflowConcern(THEME, 'develop', 'Test and Lint', '- ジョブ「Backend」');
    concern.title = filedTitle;
    expect(await promoteBacklogForTheme(1)).toBe(0);
    expect(markConcernResolved).toHaveBeenCalledWith(501, true);
  });

  test('workflow 名に「 / 」があっても起票した workflow の run を読む', async () => {
    await fileJobConcern(THEME, 'develop', 'CI / Tests', { name: JOB }, FILED_BODY);
    concern.title = filedTitle;
    expect(await promoteBacklogForTheme(1)).toBe(1);
    expect(ghCalls[0]).toContain('--workflow=CI / Tests');
    expect(markConcernResolved).not.toHaveBeenCalled();
  });

  test('gh が失敗しても待つ間に閉じられた懸念は起票しない', async () => {
    ghFails = true;
    dismissedDuringGh = true;
    expect(await promoteBacklogForTheme(1)).toBe(0);
    expect(convertConcernToTask).not.toHaveBeenCalled();
  });

  test('場面4: gh が失敗したら今までどおり起票する', async () => {
    ghFails = true;
    expect(await promoteBacklogForTheme(1)).toBe(1);
    expect(writtenContent).toBeNull();
    expect(markConcernResolved).not.toHaveBeenCalled();
  });
});
