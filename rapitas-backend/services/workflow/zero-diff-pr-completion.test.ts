/**
 * zero-diff-pr-completion tests (task 1665)
 *
 * An empty-diff conflict-resolution task completes only when its TARGET PR is
 * confirmed mergeable or merged AND the evidence row was written. GitHub, git
 * and the database are doubles.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const BASE_TASK = {
  title: 'PR #1804 の競合を解く',
  description: '' as string | null,
  githubPrId: 1804 as number | null,
  theme: { repositoryUrl: 'https://github.com/o/r', workingDirectory: '/repo' },
};
let task: typeof BASE_TASK | null = { ...BASE_TASK };
let session: { worktreePath: string } | null = { worktreePath: '/wt' };
let prRow: { linkedTaskId: number | null } | null = { linkedTaskId: 1 };
const calls: string[] = [];
const createEvidence = mock(async (_a: { data: { cause: string; metadata: string } }) => {
  calls.push('evidence');
});
mock.module('../../config', () => ({
  prisma: {
    task: { findUnique: async () => task },
    agentSession: { findFirst: async () => session },
    gitHubIntegration: { findUnique: async () => ({ ownerName: 'o', repositoryName: 'r' }) },
    gitHubPullRequest: { findFirst: async () => prRow },
    workflowTransition: { create: createEvidence },
  },
}));

let completion = { committed: true, reason: 'conflict_resolution_completed' };
const completeDefault = async (_db: unknown, _r: unknown, _c: { cause: string }) => {
  calls.push('complete');
  return completion;
};
const complete = mock(completeDefault);
mock.module('./requirement-replan-commit', () => ({ completeReviewedTask: complete }));
let mergeRequired = false;
mock.module('./verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: async () => mergeRequired,
}));
// A CAS double of holdForRequiredMerge: it parks the task only from the status it is in.
let wfStatus = 'verify_done';
const hold = mock(async (p: { fromStatus: string | null }) => {
  calls.push('hold');
  if (p.fromStatus !== wfStatus) return false;
  wfStatus = 'verify_done';
  return true;
});
mock.module('./required-merge-hold', () => ({ holdForRequiredMerge: hold }));

const { classifyZeroDiffTarget, applyZeroDiffClaimExemption } =
  await import('./zero-diff-pr-completion');
const { settleZeroDiffConflict } = await import('./zero-diff-pr-settle');
const { validateVerify } = await import('./phase-output-validator');
const { mergeChecks } = await import('../agents/verification/verifier-project-lint');

type Deps = NonNullable<Parameters<typeof classifyZeroDiffTarget>[1]>;
type Pr = Awaited<ReturnType<NonNullable<Deps['readPr']>>>;

const OPEN: Pr = {
  number: 1804,
  state: 'OPEN',
  mergedAt: null,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'BLOCKED',
  headRefOid: 'abc',
};
const baseArgs: Array<string | null> = [];
const readPr = mock(async (_repo: string, _n: number): Promise<Pr> => OPEN);
function deps(over: Deps = {}): Deps {
  return {
    pathExists: () => true,
    resolveBaseBranch: async () => 'develop',
    countDiff: async (_wt, base) => {
      baseArgs.push(base);
      return 0;
    },
    resolveIntegrationId: async () => 7,
    readPr,
    sleep: async () => {},
    ...over,
  };
}
const withPr = (pr: Partial<Pr>) => deps({ readPr: async () => ({ ...OPEN, ...pr }) });

beforeEach(() => {
  task = { ...BASE_TASK };
  session = { worktreePath: '/wt' };
  prRow = { linkedTaskId: 1 };
  completion = { committed: true, reason: 'conflict_resolution_completed' };
  mergeRequired = false;
  wfStatus = 'verify_done';
  calls.length = 0;
  baseArgs.length = 0;
  readPr.mockClear();
  createEvidence.mockClear();
  complete.mockClear();
  complete.mockImplementation(completeDefault);
  hold.mockClear();
});

describe('classifyZeroDiffTarget', () => {
  test('mergeable open PR is confirmed with evidence', async () => {
    const v = await classifyZeroDiffTarget(10, deps());
    expect(v).toMatchObject({
      kind: 'confirmed',
      form: 'manual',
      evidence: { prNumber: 1804, repository: 'o/r', headSha: 'abc', mergeable: 'MERGEABLE' },
    });
    expect(readPr).toHaveBeenCalledWith('o/r', 1804);
    expect(baseArgs).toEqual(['develop']);
  });

  test('merged PR is confirmed even when GitHub reports UNKNOWN mergeability', async () => {
    const v = await classifyZeroDiffTarget(
      10,
      withPr({
        state: 'MERGED',
        mergedAt: '2026-11-30T00:00:00Z',
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'UNKNOWN',
      }),
    );
    expect(v.kind).toBe('confirmed');
  });

  test('the system title is the system form, and the description alone can name the PR', async () => {
    task = { ...BASE_TASK, title: 'PR #1804 の競合を解消' };
    expect(await classifyZeroDiffTarget(10, deps())).toMatchObject({ form: 'system' });
    task = { ...BASE_TASK, title: '後始末', description: 'PR #1804「x」のマージ競合を解消する' };
    expect(await classifyZeroDiffTarget(10, deps())).toMatchObject({
      kind: 'confirmed',
      form: 'manual',
    });
  });

  test.each([
    ['conflicting', { mergeable: 'CONFLICTING' }, 'pr_conflicting', true],
    ['dirty', { mergeStateStatus: 'DIRTY' }, 'pr_conflicting', true],
    [
      'unknown',
      { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
      'pr_mergeability_unknown',
      false,
    ],
    ['null mergeable', { mergeable: null }, 'pr_mergeability_unknown', false],
    ['closed', { state: 'CLOSED' }, 'pr_closed', false],
    ['merged without time', { state: 'MERGED' }, 'merged_without_timestamp', false],
    ['another number', { number: 99 }, 'pr_number_mismatch', false],
  ])('%s PR is unconfirmed', async (_n, pr, reason, dirty) => {
    expect(await classifyZeroDiffTarget(10, withPr(pr))).toMatchObject({
      kind: 'unconfirmed',
      reason,
      dirty,
    });
  });

  test('UNKNOWN is re-read before giving up', async () => {
    readPr.mockResolvedValueOnce({ ...OPEN, mergeable: 'UNKNOWN' });
    expect((await classifyZeroDiffTarget(10, deps())).kind).toBe('confirmed');
    expect(readPr).toHaveBeenCalledTimes(2);
  });

  const fail = async (): Promise<never> => {
    throw new Error('x');
  };
  test.each([
    ['PR fetch', deps({ readPr: fail }), 'lookup_failed'],
    ['diff', deps({ countDiff: fail }), 'diff_unavailable'],
    ['repository', deps({ resolveIntegrationId: async () => null }), 'repository_unresolved'],
    ['worktree', deps({ pathExists: () => false }), 'no_worktree'],
  ])('%s failure is unconfirmed', async (_n, d, reason) => {
    expect(await classifyZeroDiffTarget(10, d)).toMatchObject({ kind: 'unconfirmed', reason });
  });

  test('missing PR row or the task’s own PR is unconfirmed', async () => {
    prRow = null;
    expect(await classifyZeroDiffTarget(10, deps())).toMatchObject({
      reason: 'pr_not_on_record',
    });
    prRow = { linkedTaskId: 10 };
    expect(await classifyZeroDiffTarget(10, deps())).toMatchObject({
      reason: 'pr_is_own_deliverable',
    });
  });

  test('no PR id, another number, a longer number, or a diff is not applicable', async () => {
    const na = async () => (await classifyZeroDiffTarget(10, deps())).kind;
    task = { ...BASE_TASK, githubPrId: null };
    expect(await na()).toBe('not_applicable');
    task = { ...BASE_TASK, githubPrId: 5 };
    expect(await na()).toBe('not_applicable');
    task = { ...BASE_TASK, githubPrId: 180 };
    expect(await na()).toBe('not_applicable');
    task = null;
    expect(await na()).toBe('not_applicable');
    task = { ...BASE_TASK };
    expect((await classifyZeroDiffTarget(10, deps({ countDiff: async () => 1 }))).kind).toBe(
      'not_applicable',
    );
  });

  // A task that only mentions, quotes or rules out resolving the PR is not a
  // resolver: an already-mergeable PR must not complete its unrelated work.
  test('a negated, excluded or quoted mention is not applicable', async () => {
    const kindFor = async (title: string, description: string) => {
      task = { ...BASE_TASK, title, description };
      return (await classifyZeroDiffTarget(10, deps())).kind;
    };
    const fix = '競合検知の通知を修正';
    for (const description of [
      'PR #1804 の競合を解消することは対象外。通知処理を修正する',
      'PR #1804 の競合を解決しない',
      'PR #1804 の競合を解消するのではなく、通知を直す',
      'PR #1804 の競合を解く作業は不要',
      '対象外: PR #1804 の競合を解消',
      '「PR #1804 の競合を解く」タスクの通知を直す',
    ]) {
      expect(await kindFor(fix, description)).toBe('not_applicable');
    }
    // Wordings no negation list can enumerate: only an affirmative ending counts.
    for (const description of [
      'PR #1804 の競合を解く必要はない。通知処理を修正する',
      'PR #1804 の競合を解消する必要はありません',
      'PR #1804 の競合を解消できるか調べる',
      'PR #1804 の競合を解消したかを確認する',
    ]) {
      expect(await kindFor(fix, description)).toBe('not_applicable');
    }
    // A past-tense record or a premise is history, not the task's own goal.
    for (const [title, description] of [
      ['回帰テストを追加', '前提: 別タスクで PR #1804 の競合を解消した。'],
      ['運用手順を更新', '昨日、担当者が PR #1804 の競合を解決した。'],
      ['競合原因を調査', '作業記録: PR #1804 の競合を解いた。'],
      ['回帰テストを追加', 'PR #1804 の競合を解消しました'],
      ['回帰テストを追加', '前提: PR #1804 の競合を解消する'],
      ['回帰テストを追加', '経緯: PR #1804 の競合を解決して'],
    ]) {
      expect(await kindFor(title, description)).toBe('not_applicable');
    }
    // The statement must stand alone, and no sentence of the same text may rule
    // the work out, assign it elsewhere or cite it as an example.
    for (const description of [
      'PR #1804 の競合を解消。ただし、この作業は本タスクの対象外。',
      '別タスクでPR #1804 の競合を解消。本タスクでは調査資料を更新する。',
      '依頼文の例: PR #1804 の競合を解消。実際の依頼対象はPR #1900。',
      '対応しない項目: PR #1804 の競合を解消',
      'PR #1804 の競合を解消する。これは別タスクで行う。',
      '担当者Aが PR #1804 の競合を解消する',
      'PR #1804 の競合を解消する（対象外）',
      'PR #1804 の競合を解消する。ただし本タスクの対象外',
      'PR #1804 の競合を解消し、確認しない',
      'PR #1804 の競合を解消する。実際の依頼対象はPR #1900。',
    ]) {
      expect(await kindFor('資料を更新', description)).toBe('not_applicable');
    }
    // Constraints about OTHER things beside a real request keep it a request.
    for (const description of [
      'PR #1804 の競合を解消する。不要な変更は行わない。',
      'PR #1804 の競合を解消する。既存のテストは削除しない。',
      'PR #1804 の競合を解消する。別のタスクには変更を加えない。',
      'PR #1804 の競合を解消する（機能追加は含まない）。',
      '目的：PR #1804 の競合を解消し、マージ可能にする。',
      'PR #1804 の競合を解消すること。',
      'PR #1804 の競合を解消する。古い手順は不要',
      'PR #1804 の競合を解消する。これまでの変更は削除しない。',
    ]) {
      expect(await kindFor('資料を更新', description)).toBe('confirmed');
    }
    expect(await kindFor(fix, '- 目的: PR #1804 の競合を解消する')).toBe('confirmed');
    expect(await kindFor(fix, '1. PR #1804 の競合を解く')).toBe('confirmed');
    expect(await kindFor(fix, 'PR #1804 の競合を解いてください')).toBe('confirmed');
    expect(await kindFor('PR #1804 の競合を解消', '')).toBe('confirmed');
  });

  test('a system resolver without a worktree keeps its existing path', async () => {
    task = { ...BASE_TASK, title: 'PR #1804 の競合を解消' };
    session = null;
    expect((await classifyZeroDiffTarget(10, deps())).kind).toBe('not_applicable');
  });
});

describe('settleZeroDiffConflict', () => {
  const receipt = { taskId: 10 } as Parameters<typeof settleZeroDiffConflict>[0]['receipt'];
  async function confirmed(title = BASE_TASK.title) {
    task = { ...BASE_TASK, title };
    const v = await classifyZeroDiffTarget(10, deps());
    if (v.kind !== 'confirmed') throw new Error('not confirmed');
    return v;
  }

  test('writes the evidence before completing a manual task, even with a required merge', async () => {
    mergeRequired = true;
    const r = await settleZeroDiffConflict({ verdict: await confirmed(), receipt, source: 't' });
    expect(r).toEqual({ outcome: 'completed', already: false });
    expect(calls).toEqual(['evidence', 'complete']);
    const row = createEvidence.mock.calls[0][0].data;
    expect(row.cause).toBe('zero_diff_pr_verified');
    expect(JSON.parse(row.metadata)).toMatchObject({ prNumber: 1804, headSha: 'abc' });
    expect(complete.mock.calls[0][2].cause).toBe('conflict_resolution_completed');
  });

  test('a system task with a required merge is held, not completed', async () => {
    mergeRequired = true;
    const verdict = await confirmed('PR #1804 の競合を解消');
    const r = await settleZeroDiffConflict({ verdict, receipt, source: 't' });
    expect(r.outcome).toBe('held');
    expect(calls).toEqual(['evidence', 'hold']);
  });

  test('an evidence write failure completes and holds nothing', async () => {
    const verdict = await confirmed();
    createEvidence.mockRejectedValueOnce(new Error('db down'));
    await expect(settleZeroDiffConflict({ verdict, receipt, source: 't' })).rejects.toThrow(
      'db down',
    );
    expect(complete).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
  });

  test('a CLI caller at in_progress is parked at verify_done for the required merge', async () => {
    mergeRequired = true;
    wfStatus = 'in_progress';
    const verdict = await confirmed('PR #1804 の競合を解消');
    const r = await settleZeroDiffConflict({
      verdict,
      receipt,
      source: 't',
      fromStatus: 'in_progress',
    });
    expect(r.outcome).toBe('held');
    expect(wfStatus).toBe('verify_done');
    expect(JSON.parse(createEvidence.mock.calls[0][0].data.metadata).prNumber).toBe(1804);
  });

  test('a hold whose CAS loses is reported as lost, not held, and nothing completes', async () => {
    mergeRequired = true;
    wfStatus = 'blocked';
    const verdict = await confirmed('PR #1804 の競合を解消');
    const r = await settleZeroDiffConflict({
      verdict,
      receipt,
      source: 't',
      fromStatus: 'in_progress',
    });
    expect(r.outcome).toBe('lost');
    expect(wfStatus).toBe('blocked');
    expect(complete).not.toHaveBeenCalled();
  });

  test('two settles over one CAS complete the task exactly once', async () => {
    let done = false;
    let commits = 0;
    complete.mockImplementation(async () => {
      calls.push('complete');
      if (done) return { committed: false, reason: 'already_completed' };
      done = true;
      commits++;
      return { committed: true, reason: 'conflict_resolution_completed' };
    });
    const verdict = await confirmed();
    const [a, b] = await Promise.all([
      settleZeroDiffConflict({ verdict, receipt, source: 'http' }),
      settleZeroDiffConflict({ verdict, receipt, source: 'cli', fromStatus: 'in_progress' }),
    ]);
    expect(commits).toBe(1);
    expect([a.already, b.already].sort()).toEqual([false, true]);
    expect(a.outcome).toBe('completed');
    expect(b.outcome).toBe('completed');
  });

  test('a second call is a success without a second completion; a held completion throws', async () => {
    const verdict = await confirmed();
    completion = { committed: false, reason: 'already_completed' };
    expect(await settleZeroDiffConflict({ verdict, receipt, source: 't' })).toEqual({
      outcome: 'completed',
      already: true,
    });
    completion = { committed: false, reason: 'execution_superseded' };
    await expect(settleZeroDiffConflict({ verdict, receipt, source: 't' })).rejects.toThrow(
      'execution_superseded',
    );
  });
});

describe('applyZeroDiffClaimExemption', () => {
  const report = (extra = '', claim: Record<string, unknown> = {}) =>
    [
      '## 検証結果サマリ',
      '変更不要。',
      '## テスト結果',
      '対象なし。',
      '## チェックリスト',
      '- ✅ 競合解消',
      extra,
      '```json:verify-claim',
      JSON.stringify({
        version: 1,
        overall: 'success',
        runId: 'r1',
        sha: 's1',
        tests: { ran: false, failed: 0, passed: null },
        ...claim,
      }),
      '```',
    ].join('\n');
  // The job shape comes from the real merge of zero test parts (empty diff).
  const job = (over: Record<string, unknown> = {}) => ({
    job: {
      runId: 'r1',
      status: 'completed',
      ok: true,
      revision: 's1',
      checks: [mergeChecks('test', [])],
      ...over,
    },
  });
  const run = (content: string, measured = job(), d = deps()) =>
    applyZeroDiffClaimExemption(
      { taskId: 10, content, measured, result: validateVerify(content, undefined, measured) },
      d,
    );

  test('a confirmed empty-diff task passes despite tests-not-run', async () => {
    const content = report();
    expect(validateVerify(content, undefined, job()).summary).toContain('tests-not-run');
    expect((await run(content)).ok).toBe(true);
  });

  test('an unconfirmed target keeps the rejection', async () => {
    const r = await run(report(), job(), withPr({ mergeable: 'CONFLICTING' }));
    expect(r.ok).toBe(false);
  });

  test('job-not-ok, a lost pass count, and a failure line are not waived', async () => {
    expect((await run(report(), job({ ok: false }))).summary).toContain('job-not-ok');
    const lost = job({
      checks: [{ name: 'test', ran: true, ok: true, errorCount: 0 }],
    });
    expect(
      (await run(report('', { tests: { ran: true, failed: 0, passed: null } }), lost)).ok,
    ).toBe(false);
    expect((await run(report('全体判定: ❌ 検証失敗'))).ok).toBe(false);
  });
});
