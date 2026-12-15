/**
 * verification-job-begin.git.test
 *
 * Reproduces task 1732 on a temporary git repository — develop was merged into
 * the worktree but never committed — and follows the refusal and an interrupted
 * run from beginVerificationRun to the status GET and the self-check hold.
 * Only existing modules are imported, so the test fails by behaviour without the fix.
 */
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
}));
mock.module('../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => ({ title: 'Feature', description: '', acceptanceCriteria: null }),
    },
  },
}));
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: async () => ({ ok: true, summary: 'ok', checks: [] }),
  renderVerificationMarkdown: () => '',
  looksLikeBugFixTask: () => false,
  requiresTestsForTask: () => false,
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('./workflow-files/plan-absence', () => ({ isPlanConfirmedAbsent: async () => false }));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));
mock.module('./self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: () => {}, markFinished: () => {} }),
}));
mock.module('./self-check/self-review-once', () => ({
  PANEL_EVENTS: {},
  panelCorrelationId: () => 'c',
  runSelfReviewForJob: async () => undefined,
}));

interface Event {
  eventType: string;
  correlationId?: string;
  payload: Record<string, unknown>;
}
const events: Event[] = [];
let failAppend = false;
mock.module('../memory/timeline', () => ({
  appendEvent: async (e: Event) => {
    if (failAppend) throw new Error('timeline down');
    events.push(JSON.parse(JSON.stringify(e)) as Event);
  },
  queryEvents: async (q: { correlationId?: string }) => ({
    events: events.filter((e) => e.correlationId === q.correlationId),
  }),
}));

const { beginVerificationRun } = await import('./verification-job-runner');
const { getLatestJob } = await import('./verification-job-store');
const { handleRunVerificationLatest } =
  await import('../../routes/workflow/handlers/workflow-handlers-verification-status');
const { applySelfCheckHandoff } = await import('./self-check/self-check-apply');
type Deps = NonNullable<Parameters<typeof applySelfCheckHandoff>[1]>;

// Each case builds a real repository; Windows needs more than the 5s default.
setDefaultTimeout(60_000);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  events.length = 0;
  failAppend = false;
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const writeMany = (cwd: string, prefix: string, count: number, body: string) => {
  for (let i = 0; i < count; i++) writeFileSync(join(cwd, `${prefix}${i}.txt`), `${body} ${i}\n`);
};

/** A task branch plus an `origin/develop` that moved by `incoming` files. */
function repoBehindDevelop(incoming = 20): string {
  const dir = mkdtempSync(join(tmpdir(), 'verify-begin-'));
  roots.push(dir);
  git(dir, 'init', '-q', '-b', 'develop');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'seed');
  git(dir, 'checkout', '-qb', 'task');
  writeFileSync(join(dir, 'own.txt'), 'own\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'task work');
  git(dir, 'checkout', '-q', 'develop');
  writeMany(dir, 'incoming', incoming, 'from develop');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'develop moved');
  git(dir, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  git(dir, 'checkout', '-q', 'task');
  return dir;
}

/** Task 1732: the merge is in the working tree, HEAD and MERGE_HEAD are not. */
function repoWithUncommittedMerge(): string {
  const dir = repoBehindDevelop();
  git(dir, 'merge', '--no-commit', '--no-ff', 'origin/develop');
  rmSync(join(dir, '.git', 'MERGE_HEAD'));
  return dir;
}

/** Make the latest start event look like it belongs to a dead server process. */
function interruptLatest(): void {
  for (const e of events) {
    if (e.eventType === 'verification_job_started') e.payload.processInstanceId = 'dead-process';
  }
}

async function latestResponse(taskId: number) {
  return (await handleRunVerificationLatest({
    params: { taskId: String(taskId) },
    set: {},
  })) as Record<string, unknown>;
}

/** Run the real hand-off over the recorded job and return the reasons it held on. */
async function holdReasons(taskId: number, worktreePath: string) {
  let held = '';
  const deps = {
    readTask: async () => ({
      title: 't',
      workflowStatus: 'in_progress',
      acceptanceCriteria: null,
      description: null,
    }),
    findWorktree: async () => worktreePath,
    latestJob: getLatestJob,
    loadRecord: async () => null,
    currentFingerprint: async () => 'fp',
    causesNewestFirst: async () => [],
    entryStatus: async () => 'plan_approved',
    casStatus: async () => true,
    writeQuestion: async () => {},
    recordTransition: async (input: { metadata?: unknown }) => {
      held = JSON.stringify(input.metadata);
    },
    latestExecutionId: async () => null,
    resumeRunner: async () => {},
  } as unknown as Deps;
  const decision = await applySelfCheckHandoff(taskId, deps, async () => {});
  return { decision, held };
}

describe('uncommitted merge (task 1732)', () => {
  test('1732 の形は測定を始めず理由を返す', async () => {
    const dir = repoWithUncommittedMerge();
    const headBefore = git(dir, 'rev-parse', 'HEAD');
    await expect(beginVerificationRun(1, dir)).rejects.toMatchObject({
      name: 'VerificationRefusedError',
      changedFileCount: 21,
      message: expect.stringContaining('git merge origin/develop'),
    });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(headBefore);
    const response = await latestResponse(1);
    expect(response).toMatchObject({ status: 'failed', changedFileCount: 21 });
    expect(String(response.error)).toContain('git commit');
  });

  test('拒否したジョブは保留になる', async () => {
    const dir = repoWithUncommittedMerge();
    // An older pass must not stand in for the refused run.
    events.push({
      eventType: 'verification_job_started',
      correlationId: 'verify-job-2',
      payload: { runId: 'old', startedAt: '2026-01-01T00:00:00.000Z' },
    });
    events.push({
      eventType: 'verification_job_finished',
      correlationId: 'verify-job-2',
      payload: { runId: 'old', status: 'completed', ok: true, fingerprintAtFinish: 'fp' },
    });
    await expect(beginVerificationRun(2, dir)).rejects.toThrow();
    const { decision, held } = await holdReasons(2, dir);
    expect(decision).toBe('stop');
    expect(held).toContain('no_self_verification');
    expect(held).toContain('failed');
    expect(held).toContain('git merge origin/develop');
  });

  test('記録に失敗しても拒否する', async () => {
    const dir = repoWithUncommittedMerge();
    failAppend = true;
    await expect(beginVerificationRun(3, dir)).rejects.toMatchObject({
      name: 'VerificationRefusedError',
    });
  });

  test('手順どおり直すと自分の変更だけになる', async () => {
    const dir = repoWithUncommittedMerge();
    await expect(beginVerificationRun(4, dir)).rejects.toThrow();
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'merged content');
    git(dir, 'merge', '--no-edit', '--no-ff', 'origin/develop');
    const { runId } = await beginVerificationRun(4, dir);
    const job = await getLatestJob(4);
    expect(job).toMatchObject({ runId, status: 'running', changedFileCount: 1 });
  });

  test('コミット済みの取り込みは測定する', async () => {
    const dir = repoBehindDevelop();
    git(dir, 'merge', '--no-edit', '--no-ff', 'origin/develop');
    writeFileSync(join(dir, 'own.txt'), 'edited\n');
    const { runId } = await beginVerificationRun(5, dir);
    expect(await getLatestJob(5)).toMatchObject({ runId, status: 'running' });
  });
});

describe('interrupted run with an abnormal number of files', () => {
  async function interruptedWith(taskId: number, files: number) {
    const dir = repoBehindDevelop(1);
    writeMany(dir, 'mine', files - 1, 'my own change'); // plus the committed own.txt
    await beginVerificationRun(taskId, dir);
    interruptLatest();
    return dir;
  }

  test('中断した自己検証の応答に変更ファイル数が出る', async () => {
    await interruptedWith(6, 501);
    const response = await latestResponse(6);
    expect(response).toMatchObject({ status: 'interrupted', changedFileCount: 501 });
    expect(String(response.note)).toContain('変更ファイル数 501 件');
    expect(String(response.note)).toContain('異常に多い');
  });

  test('中断の保留理由に変更ファイル数が出る', async () => {
    const dir = await interruptedWith(7, 501);
    const { decision, held } = await holdReasons(7, dir);
    expect(decision).toBe('stop');
    expect(held).toContain('interrupted');
    expect(held).toContain('変更ファイル数 501 件');
  });

  test('異常の注記は500件超', async () => {
    await interruptedWith(8, 500);
    const response = await latestResponse(8);
    expect(response.changedFileCount).toBe(500);
    expect(String(response.note)).toContain('変更ファイル数 500 件');
    expect(String(response.note)).not.toContain('異常に多い');
  });

  test('件数が無ければ従来の文面', async () => {
    // A start event written before the count existed.
    events.push({
      eventType: 'verification_job_started',
      correlationId: 'verify-job-9',
      payload: { runId: 'legacy', startedAt: '2026-01-01T00:00:00.000Z' },
    });
    const response = await latestResponse(9);
    expect(response.note).toBe(
      'サーバープロセス再起動または長時間無応答のため中断と判定されました',
    );
    expect(response.changedFileCount).toBeUndefined();
    const { held } = await holdReasons(9, '.');
    expect(JSON.parse(held).blockers[0].detail).toBe(
      '最新の自己検証が interrupted のまま。run-verification を実行して completed を待つ',
    );
  });
});
