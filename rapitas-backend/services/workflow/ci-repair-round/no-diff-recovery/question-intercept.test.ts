/**
 * question-intercept tests (task 1659, AC1) — driven through the real
 * prepareAndPersistContent: in a CI-repair round with no diff, a question save
 * re-runs the failed job once and is not persisted. Only gh, git, the report
 * writer and the DB are faked, so this file also runs against the pre-change
 * code (where the question is simply saved and nothing is re-run).
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const TASK = 1659;
const HEAD = 'f'.repeat(40);

interface Row {
  taskId: number;
  cause: string;
  metadata: string;
  createdAt: Date;
}
let rows: Row[] = [];
let clock = 0;
const at = () => new Date(Date.now() - 60_000 + ++clock * 10);
let task = { status: 'in-progress', workflowStatus: 'in_progress' };
let gh: string[] = [];
let saved: string[] = [];
let dirty = '';
let behindBy = 0;

function add(cause: string, metadata: Record<string, unknown> = {}) {
  rows.push({ taskId: TASK, cause, metadata: JSON.stringify(metadata), createdAt: at() });
}

type Where = { cause?: string | { in: string[] }; NOT?: { cause: { in: string[] } } };
function matching(where: Where): Row[] {
  const { cause, NOT } = where;
  return rows
    .filter((r) =>
      cause == null
        ? true
        : typeof cause === 'string'
          ? r.cause === cause
          : cause.in.includes(r.cause),
    )
    .filter((r) => !NOT || !NOT.cause.in.includes(r.cause))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

const db = {
  task: {
    findUnique: async () => ({
      ...task,
      githubPrId: 7,
      haltReason: null,
      theme: { defaultBranch: 'develop' },
      developerModeConfig: { agentSessions: [{ worktreePath: '/wt', branchName: 'bugfix/t' }] },
    }),
    updateMany: async (a: { data: Record<string, string> }) => {
      task = { status: a.data.status, workflowStatus: a.data.workflowStatus };
      return { count: 1 };
    },
  },
  gitHubPullRequest: { findMany: async () => [] },
  agentExecution: { findFirst: async () => null },
  workflowQueueItem: { updateMany: async () => ({ count: 0 }) },
  workflowTransition: {
    findMany: async (a: { where: Where }) => matching(a.where),
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    count: async (a: { where: Where }) => matching(a.where).length,
    create: async (a: { data: { cause: string; metadata: string } }) => {
      rows.push({ ...a.data, taskId: TASK, createdAt: at() });
      return {};
    },
  },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
};

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
mock.module('../../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../config', () => ({ prisma: db, createLogger: () => logger }));

const realFiles = await import('../../workflow-file-utils');
mock.module('../../workflow-file-utils', () => ({
  ...realFiles,
  writeWorkflowFile: async (_id: number, _type: string, content: string) => {
    saved.push(content);
    return content;
  },
}));

const realGit = await import('../../../github/git-exec');
mock.module('../../../github/git-exec', () => ({
  ...realGit,
  runGitCommand: async (args: string[]) => {
    if (args[0] === 'status') return dirty;
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'bugfix/t';
    if (args[0] === 'rev-parse') return HEAD;
    if (args[0] === 'rev-list') return '0\n';
    return '';
  },
}));

const realChild = await import('node:child_process');
mock.module('node:child_process', () => ({
  ...realChild,
  exec: (cmd: string, _o: unknown, cb: (e: Error | null, r?: unknown) => void) => {
    gh.push(cmd);
    let stdout = '';
    if (cmd.includes('--json headRefOid')) stdout = JSON.stringify({ headRefOid: HEAD });
    if (cmd.includes('pr checks')) {
      stdout = JSON.stringify([
        {
          name: 'Test Backend',
          bucket: 'fail',
          link: 'https://github.com/o/r/actions/runs/900/job/1',
        },
      ]);
    }
    if (cmd.includes('/compare/')) stdout = String(behindBy);
    if (cmd.includes('run view 900')) {
      stdout = JSON.stringify({ headSha: HEAD, status: 'completed' });
    }
    cb(null, { stdout, stderr: '' });
  },
}));

process.env.RAPITAS_AUTOMERGE_CHECKS = 'Test Backend';

const { prepareAndPersistContent } =
  await import('../../../../routes/workflow/handlers/file-save/content-prep');

const options = (option: Record<string, unknown>) =>
  [
    '# 実装フェーズからの質問',
    '',
    'CI を再実行してください。',
    '',
    '```json:options',
    JSON.stringify({
      questions: [
        { id: 'q1', summary: '再実行', options: [{ key: 'A', label: '再実行する', ...option }] },
      ],
    }),
    '```',
  ].join('\n');

const save = (content: string) =>
  prepareAndPersistContent({
    taskId: TASK,
    fileType: 'question',
    body: { content },
    currentStatusForGuard: 'in_progress',
  });

const reruns = () => gh.filter((c) => c.includes('run rerun'));

beforeEach(() => {
  rows = [];
  clock = 0;
  gh = [];
  saved = [];
  dirty = '';
  behindBy = 0;
  task = { status: 'in-progress', workflowStatus: 'in_progress' };
  add('verify_awaiting_required_merge');
  add('ci_repair', { headSha: HEAD, failedChecks: ['Test Backend'] });
});

describe('question save in a no-diff CI-repair round', () => {
  test('re-runs the failed job once, records it and does not save the question', async () => {
    const out = await save(options({ requiresOperatorAction: true }));

    expect(saved).toEqual([]);
    expect(reruns()).toHaveLength(1);
    expect(reruns()[0]).toContain('run rerun 900 --failed');
    expect(out).toMatchObject({
      ok: false,
      status: 200,
      body: { success: true, questionSaved: false, workflowStatus: 'verify_done' },
    });
    expect(rows.map((r) => r.cause).slice(-2)).toEqual([
      'ci_no_diff_rerun',
      'verify_awaiting_required_merge',
    ]);
    const meta = JSON.parse(rows.at(-2)!.metadata);
    expect(meta).toMatchObject({
      headSha: HEAD,
      failedChecks: ['Test Backend'],
      runIds: ['900'],
    });
    expect(task).toEqual({ status: 'in-progress', workflowStatus: 'verify_done' });
  });

  test('a head behind its base is updated instead of re-run', async () => {
    behindBy = 2;
    const out = await save(options({}));

    expect(out).toMatchObject({ ok: false, status: 200, body: { questionSaved: false } });
    expect(gh.filter((c) => c.includes('pr update-branch 7'))).toHaveLength(1);
    expect(reruns()).toEqual([]);
    expect(rows.map((r) => r.cause)).toContain('ci_no_diff_update_branch');
  });

  test('a re-sent question gets the same answer and nothing runs again', async () => {
    await save(options({}));
    const out = await save(options({}));

    expect(out).toMatchObject({ ok: false, status: 200, body: { questionSaved: false } });
    expect(saved).toEqual([]);
    expect(reruns()).toHaveLength(1);
  });

  test.each([
    ['a gate-changing option', options({ mutatesGate: true })],
    ['a plan-revision option', options({ planRevision: true })],
    ['an unparseable options block', '# 質問\n\n```json:options\n{oops\n```\n'],
  ])('keeps the question with %s', async (_name, content) => {
    const out = await save(content);

    expect(out.ok).toBe(true);
    expect(saved).toHaveLength(1);
    expect(reruns()).toEqual([]);
  });

  test.each<[string, () => void]>([
    ['outside a CI-repair round', () => void (rows = [])],
    ['with changes in the worktree', () => void (dirty = ' M src/fix.ts')],
    [
      'once the same head was already re-run',
      () => {
        add('ci_no_diff_rerun', { headSha: HEAD, attemptId: 'old' });
        add('verify_awaiting_required_merge', { source: 'ci_no_diff_recovery' });
        add('ci_repair', { headSha: HEAD });
      },
    ],
  ])('is saved as before %s', async (_name, arrange) => {
    arrange();
    const out = await save(options({}));

    expect(out.ok).toBe(true);
    expect(saved).toHaveLength(1);
    expect(reruns()).toEqual([]);
  });
});
