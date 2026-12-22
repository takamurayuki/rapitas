/**
 * backlog-promoter-execute.origin-resolved.test
 *
 * The production promotion entry creates no task for an out-of-criteria finding
 * whose cited lines are gone from the origin task's merged head. Only the DB,
 * gh (child_process) and the backlog lists are replaced.
 */
import { createHash } from 'node:crypto';
import * as childProcess from 'node:child_process';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const CITED = 'const CLAUDE_RE = /claude-(\\d+)/;';
const normalized = CITED.replace(/[\s,]/g, '');
const CITE_TAG = `cite:${createHash('sha256').update(normalized).digest('hex')}:${normalized.length}:src/a.ts`;

const CONCERN = {
  id: 501,
  title: '日付付きの名前を新しい版と読む',
  detail: '指摘',
  severity: 'high',
  location: 'src/a.ts:1',
  source: 'adversarial_review_out_of_criteria',
  originTaskId: 2200,
  themeId: 1,
  createdAt: new Date('2026-12-21T11:20:00Z'),
};

let headContent = '';
const realExecFile = childProcess.execFile;
mock.module('node:child_process', () => ({
  ...childProcess,
  execFile: (file: string, args: string[], options: unknown, cb: unknown) => {
    if (!/gh(\.exe)?"?$/i.test(file)) {
      return (realExecFile as (...a: unknown[]) => unknown)(file, args, options, cb);
    }
    const stdout =
      args[0] === 'pr'
        ? JSON.stringify({
            state: 'MERGED',
            headRefOid: 'a'.repeat(40),
            mergedAt: '2026-12-21T12:00:00Z',
          })
        : headContent;
    (cb as (e: Error | null, out: unknown) => void)(null, { stdout, stderr: '' });
    return undefined;
  },
}));

let tags: string[] = [];
mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    knowledgeEntry: {
      findUnique: async () => ({ validationStatus: null, tags: JSON.stringify(tags) }),
      update: async (args: { data: { tags: string } }) => {
        tags = JSON.parse(args.data.tags) as string[];
        return {};
      },
    },
    theme: { findUnique: async () => ({ workingDirectory: null }) },
    task: { update: async () => ({}), findUnique: async () => ({ status: 'done' }) },
    gitHubPullRequest: {
      findFirst: async () => ({
        prNumber: 2275,
        url: 'https://example.invalid/pr/2275',
        state: 'merged',
        headBranch: 'feature/x',
        integration: { ownerName: 'o', repositoryName: 'r' },
      }),
    },
  },
}));

const convertConcernToTask = mock(async () => 9001 as number | null);
const markConcernResolved = mock(async () => true);
const events: Array<Record<string, unknown>> = [];
// Spread the real exports: modules further down the graph import others of them.
const realBacklog = await import('../../memory/concern-backlog-service');
mock.module('../../memory/concern-backlog-service', () => ({
  ...realBacklog,
  listConcerns: async (q: { severity?: unknown }) =>
    q.severity ? { concerns: [], total: 0 } : { concerns: [CONCERN], total: 1 },
  getConcern: async () => CONCERN,
  convertConcernToTask,
  markConcernResolved,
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
  logCycleEvent: (_name: string, payload: Record<string, unknown>) => {
    events.push(payload);
  },
}));
mock.module('../../decision-ledger', () => ({ recordFilingDecision: async () => {} }));

const { promoteBacklogForTheme } = await import('./backlog-promoter-execute');

describe('promoteBacklogForTheme and findings the origin task already fixed', () => {
  beforeEach(() => {
    convertConcernToTask.mockClear();
    markConcernResolved.mockClear();
    events.length = 0;
    tags = [CITE_TAG];
  });

  test('元のタスクで直った指摘は起票しない', async () => {
    headContent = 'const CLAUDE_RE = /claude-(\\d{1,2})$/;\n';
    expect(await promoteBacklogForTheme(1)).toBe(0);
    expect(convertConcernToTask).not.toHaveBeenCalled();
    expect(markConcernResolved).toHaveBeenCalledWith(501, true);
    expect(tags).toContain(`resolved-by:origin-task:2200:pr:2275:${'a'.repeat(40)}`);
  });

  test('引用行が残る指摘は今までどおり起票する', async () => {
    headContent = `// header\n${CITED}\n`;
    expect(await promoteBacklogForTheme(1)).toBe(1);
    expect(convertConcernToTask).toHaveBeenCalledTimes(1);
    expect(markConcernResolved).not.toHaveBeenCalled();
  });
});
