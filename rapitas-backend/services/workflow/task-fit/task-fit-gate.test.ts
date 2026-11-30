/**
 * task-fit-gate.test
 *
 * Whether a task can be handed to an agent (#1573), through the existing entry
 * settleCriteriaFromResearch only, so the same file runs against the code
 * before the change: task 1568 as first written stops there, task 1565 never
 * did and does not.
 *
 * NOTE: Inputs are inline on purpose — a fixture file would not exist at the
 * base commit and the red run would fail on the import instead of the verdict.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
let row: Row = {};
const taskUpdate = mock(async (_a: { data: Row }) => ({}));
mock.module('../../../config', () => ({
  prisma: { task: { findUnique: async () => row, update: taskUpdate } },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const written: string[] = [];
mock.module('../workflow-file-utils', () => ({
  writeWorkflowFile: async (_id: number, _type: string, body: string) => void written.push(body),
}));
const recordTransition = mock(async (_p: { cause: string; metadata: Row }) => undefined);
mock.module('../transition-recorder', () => ({ recordTransition }));
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
mock.module('../../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
}));

const { settleCriteriaFromResearch } = await import('../research-criteria-review');
const { parseQuestionOptionsBlock } = await import('../question-options-parser');

// Task 1568 as its first researcher received it (AgentExecution 7876, 2026-11-27T00:19Z).
const DESCRIPTION_1568 = `2026-11-27 のユーザー判断で、タスク1554 を2つに分けたうちの前半（効果の大きい部分）。後半の「赤のときに他のタスクを中断して割り込ませる」は 1554 に残し、並列が安定してから進める。

## 背景
- PR を作って CI の結果を待つ間（10〜20分）、テーマの枠を握ったままで次のタスクを選ばない（verify_awaiting_required_merge のまま currentTaskId と WorkflowQueueItem が残る）。
- 1554 は割り込み（中断と再開、取り出しの順序、競合）まで1つで作ろうとして、検証のたびに並列処理の新しい反例が出て収束しなかった（費用 約$31）。
- 1554 の作業ツリー（ブランチ bugfix/t1554-fix-task）に実装がある。そのうち、この前半に当たる部分（CI 待ちになったら item を手放す、テーマが次を選ぶ、検知の除外、画面の CI 待ちの表示）は流用してよい。割り込み（中断・再開・取り出しの門・受け入れの順序）の部分は持ち込まない。

## やること
1. CI 待ちで枠を手放す: タスクが verify_awaiting_required_merge になったら、テーマの動作中集合（currentTaskId と同伴）とその WorkflowQueueItem から外し、テーマは次のタスクを選べるようにする。スキーマは変えない（item の phase awaiting_ci と遷移の cause で表す）。
2. CI が緑: 今までどおり AutoMergeWatcher がマージを確かめて完了にする。枠は使わない。
3. CI が赤: 今までどおり ci-self-repair が修正をキューに入れる。修正は通常の選定の順番で動く（他のタスクを中断しない。割り込みはこのタスクの範囲外）。
4. 検知の除外: CI 待ちのタスクについて、zero_progress・stall・hang_backstop・queue-stall・orphan_requeue が発火しない（件数0、警告なし）。
5. 画面: タスクカードと進み具合の帯に「CI 待ち」を出し、「次に着手」と区別する。
6. 完了の件数から CI 待ちの item を除く。

## 範囲外
- CI が赤のときに他のタスクを中断・保留して修正を割り込ませること（1554 に残す）。
- 強制停止、停止確認の仕組み。

## 完了条件
- [ ] 次の表をテストにする。修正前のコードでは1行目が失敗すること。

| 状況 | 期待 |
| --- | --- |
| A が PR を作って CI 待ち、候補 B は A の PR と重ならない | テーマは B を選ぶ。A は動作中集合とキュー項目から外れる |
| 候補 B が A の PR のファイルと重なる | B は選ばれない（既存の重なりのガード） |
| A の CI が緑でマージされた | A は completed。B は影響を受けない |
| A の CI が赤 | A の修正がキューに入り、通常の順番で動く。B は止まらない |
| A が CI 待ちの間 | 上の5つの検知が A について発火しない |

- [ ] 画面で「CI 待ち」が「次に着手」と区別して表示されることをテストで示す。
- [ ] 変更したファイルのテストと、変更したファイルを直接 import しているテストファイルが通る。比較は、そのうち変更前からあるテストファイルを変更前のコードで1回だけ実行して行い、ディレクトリ全体は実行しない。変更前から落ちているものは件数と原因を verify.md に書く。

## 申し送り（作業中には確かめられないため、完了条件から外した確認事項）
- 表の5つの状況それぞれに対応するテストがあり、通る（確認方法: 変更したテストファイルの実行結果）。修正前のコードでは「A が CI 待ち、候補 B は重ならない」のテストが失敗することを確認し、その結果を verify.md に書く
- CI待ちのタスクをテーマが選定し直せることをテストで示す。A は動作中集合とキュー項目から外れ、B が選ばれる（確認方法: テーマ選定のテストファイル）
- 画面で CI 待ちのタスクカードと進み具合の帯に「CI 待ち」の表示が出て、「次に着手」とは別の文言・表示になることをテストで示す（確認方法: 画面のテストファイル）
- CI待ちのタスクについて、zero_progress・stall・hang_backstop・queue-stall・orphan_requeue の件数が0で、警告が出ないことをテストで示す（確認方法: 検知のテストファイル）
- 完了件数の集計からCI待ちのitemが除かれることをテストで示す（確認方法: 件数集計のテストファイル）`;
// Files task 1568 changed (commit 37017004b) and task 1565 changed (merge 17b681186).
const FILES_1568 = `
rapitas-backend/services/workflow/auto-merge-completion.deliverable.test.ts
rapitas-backend/services/workflow/auto-merge-completion.once.integration.test.ts
rapitas-backend/services/workflow/auto-merge-completion.ts
rapitas-backend/services/workflow/auto-merge-watcher.merge-sync.test.ts
rapitas-backend/services/workflow/auto-merge-watcher.sqlite-support.ts
rapitas-backend/services/workflow/auto-run/auto-run-active-decision.ts
rapitas-backend/services/workflow/auto-run/auto-run-advance-scope.strict.test.ts
rapitas-backend/services/workflow/auto-run/auto-run-advance-scope.ts
rapitas-backend/services/workflow/auto-run/auto-run-advance-select.test.ts
rapitas-backend/services/workflow/auto-run/auto-run-release-awaiting-ci.test.ts
rapitas-backend/services/workflow/auto-run/auto-run-release-awaiting-ci.ts
rapitas-backend/services/workflow/auto-run/auto-run-resolve-outcome.awaiting-ci.test.ts
rapitas-backend/services/workflow/auto-run/auto-run-resolve-outcome.ts
rapitas-backend/services/workflow/auto-run/auto-run-resolve-reenqueue.ts
rapitas-backend/services/workflow/auto-run/auto-run-scope-overlap.ts
rapitas-backend/services/workflow/auto-run/auto-run-selection-parallel.ts
rapitas-backend/services/workflow/auto-run/auto-run-selection-rank.ts
rapitas-backend/services/workflow/auto-run/auto-run-selection-types.ts
rapitas-backend/services/workflow/auto-run/auto-run-selection.strict-overlap.test.ts
rapitas-backend/services/workflow/auto-run/auto-run-selection.ts
rapitas-backend/services/workflow/auto-run/auto-run-tenure-guard.ts
rapitas-backend/services/workflow/auto-run/awaiting-ci-acceptance.integration.test.ts
rapitas-backend/services/workflow/auto-run/awaiting-ci-release-txn.interleave.test.ts
rapitas-backend/services/workflow/auto-run/awaiting-ci-release-txn.ts
rapitas-backend/services/workflow/auto-run/queue-wait-exemption.test.ts
rapitas-backend/services/workflow/auto-run/queue-wait-exemption.ts
rapitas-backend/services/workflow/awaiting-ci-lookup.test.ts
rapitas-backend/services/workflow/awaiting-ci-lookup.ts
rapitas-backend/services/workflow/awaiting-ci.test.ts
rapitas-backend/services/workflow/awaiting-ci.ts
rapitas-backend/services/workflow/blocked-pr-retry-recovery.hold-integration.test.ts
rapitas-backend/services/workflow/blocked-retry-dispatch.guards.test.ts
rapitas-backend/services/workflow/blocked-retry-dispatch.races.test.ts
rapitas-backend/services/workflow/blocked-retry-dispatch.resume.test.ts
rapitas-backend/services/workflow/required-merge-hold.callers.integration.test.ts
rapitas-backend/services/workflow/required-merge-hold.http-callers.integration.test.ts
rapitas-backend/services/workflow/required-merge-hold.routes.integration.test.ts
rapitas-backend/services/workflow/required-merge-hold.sqlite-fixture.ts
rapitas-backend/services/workflow/required-merge-hold.test.ts
rapitas-backend/services/workflow/required-merge-hold.ts
rapitas-backend/services/workflow/supervisor-publication-safety.test.ts
rapitas-backend/services/workflow/workflow-reconciler-requeue.blocked-stop-integration.test.ts
rapitas-backend/services/workflow/workflow-runner-item-claim.ts
rapitas-backend/services/workflow/workflow-runner-item-errors.ts
rapitas-backend/services/workflow/workflow-runner-item-loop.ts
rapitas-backend/services/workflow/workflow-runner-verify-settle.live-verifier.test.ts
rapitas-backend/services/workflow/workflow-runner-verify-settle.review-hold.test.ts
rapitas-backend/services/workflow/workflow-runner-verify-settle.test.ts
rapitas-backend/services/workflow/workflow-runner-verify-settle.ts
rapitas-backend/services/workflow/workflow-runner.advancing-phase.integration.test.ts
rapitas-backend/services/workflow/workflow-runner.claim.integration.test.ts
rapitas-backend/services/workflow/workflow-runner.ownership.integration.test.ts
rapitas-backend/services/workflow/workflow-runner.ts
rapitas-backend/tests/helpers/workflow-cli-executor-mock-state-install.ts`
  .trim()
  .split('\n');
const FILES_1565 = `
rapitas-frontend/messages/en.json
rapitas-frontend/messages/fragments/en/36-autoRun.json
rapitas-frontend/messages/fragments/ja/36-autoRun.json
rapitas-frontend/messages/ja.json
rapitas-frontend/src/app/home/_components/AutoRunPhaseSteps.tsx
rapitas-frontend/src/app/home/_components/AutoRunProgressStrip.tsx
rapitas-frontend/src/app/home/_components/AutoRunTaskSelect.tsx
rapitas-frontend/src/app/home/_components/HomeToolbar.tsx
rapitas-frontend/src/app/home/_components/__tests__/AutoRunProgressStrip.select.test.tsx
rapitas-frontend/src/app/home/_components/__tests__/useAutoRunTaskSelection.test.ts
rapitas-frontend/src/app/home/_components/useAutoRunTaskSelection.ts
rapitas-frontend/src/app/home/_components/useSelectedTaskStatus.ts`
  .trim()
  .split('\n');

const part = (title: string) => ({ title, scope: title, acceptanceCriteria: [title + 'のテスト'] });
const FIT_1568 = {
  plannedFiles: FILES_1568,
  kinds: ['workflow', 'detection', 'api', 'screen'],
  split: [part('枠の解放'), part('CI待ちの表示'), part('検知の除外')],
  openDecisions: [],
};
const FIT_1565 = { plannedFiles: FILES_1565, kinds: ['screen'], split: [], openDecisions: [] };
const DECISION = {
  id: 'd1',
  summary: '完了を誰が書くか',
  options: [
    { key: 'A', label: '監視役だけが書く', consequence: '二重の完了が起きない' },
    { key: 'B', label: '実行役も書く', consequence: '条件付き更新が要る' },
  ],
  recommended: 'A',
  recommendedReason: '書き手が1つになる',
};

const block = (label: string, value: object) =>
  ['', '```json ' + label, JSON.stringify(value), '```', ''].join('\n');
const research = (fit: object | null, review: object = { verdict: 'ok' }) =>
  '# 調査\n' + block('criteria-review', review) + (fit ? block('task-fit', fit) : '');

const task = (over: Row = {}): Row => ({
  id: 7,
  title: 'CI の結果待ちの間は枠を手放して次のタスクを進める',
  description: DESCRIPTION_1568,
  workflowStatus: 'research_done',
  acceptanceCriteria: '["変更したファイルのテストが通る"]',
  theme: { isDevelopment: true },
  ...over,
});
const questions = () => parseQuestionOptionsBlock(written[0] ?? '')?.questions ?? [];
const judged = () =>
  recordTransition.mock.calls.find((c) => c[0].cause === 'task_fit_judged')?.[0].metadata;

beforeEach(() => {
  row = task();
  written.length = 0;
  taskUpdate.mockClear();
  recordTransition.mockClear();
});

describe('size', () => {
  it('stops task 1568 as first written, asking how to split it', async () => {
    expect(await settleCriteriaFromResearch(7, research(FIT_1568))).toBe(true);
    expect(questions()[0]).toMatchObject({ id: 'split', recommended: 'split' });
    expect(questions()[0].options.map((o) => o.key)).toEqual(['split', 'keep']);
    expect(written[0]).toContain('検知の除外');
    expect(judged()).toMatchObject({ result: 'stopped', plannedFileCount: FILES_1568.length });
  });

  it('lets task 1565 go on', async () => {
    row = task({ title: '進み具合の帯でタスクを切り替える', description: '帯で切り替える' });
    expect(await settleCriteriaFromResearch(7, research(FIT_1565))).toBe(false);
    expect(written).toEqual([]);
  });

  it('records why task 1565 was not stopped', async () => {
    await settleCriteriaFromResearch(7, research(FIT_1565));
    expect(judged()).toMatchObject({ result: 'passed', plannedFileCount: 12, reasons: [] });
  });

  it('judges a task that has no criteria and no criteria review', async () => {
    row = task({ acceptanceCriteria: null });
    expect(await settleCriteriaFromResearch(7, block('task-fit', FIT_1568))).toBe(true);
  });

  it('goes on, recording unjudged, when the block is missing', async () => {
    expect(await settleCriteriaFromResearch(7, research(null))).toBe(false);
    expect(judged()).toMatchObject({ result: 'unjudged' });
  });
});

describe('undecided design', () => {
  it('stops with the options and the recommendation', async () => {
    const fit = { ...FIT_1565, openDecisions: [DECISION] };
    expect(await settleCriteriaFromResearch(7, research(fit))).toBe(true);
    expect(questions()[0]).toMatchObject({ id: 'design:d1', recommended: 'A' });
    expect(questions()[0].options.map((o) => o.label)).toEqual([
      '監視役だけが書く',
      '実行役も書く',
    ]);
  });

  it('goes on when the research reports none', async () => {
    expect(await settleCriteriaFromResearch(7, research(FIT_1565))).toBe(false);
  });

  it('asks everything in one block when the criteria also need a rewrite', async () => {
    const revise = {
      verdict: 'revise',
      findings: [{ index: 0, kind: 'ambiguous', problem: '二通りに読める' }],
      proposed: ['直した条件'],
    };
    const fit = { ...FIT_1568, openDecisions: [DECISION] };
    expect(await settleCriteriaFromResearch(7, research(fit, revise))).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0].match(/json:options/g)).toHaveLength(1);
    expect(questions().map((q) => q.id)).toEqual(['criteria', 'split', 'design:d1']);
  });
});

describe('a task the system filed', () => {
  for (const flag of ['autoCreatedFromBacklog', 'agentGenerated']) {
    it('adopts the recommendation without splitting: ' + flag, async () => {
      row = task({ [flag]: true });
      const fit = { ...FIT_1568, openDecisions: [DECISION] };
      expect(await settleCriteriaFromResearch(7, research(fit))).toBe(false);
      expect(written).toEqual([]);
      const description = String(taskUpdate.mock.calls[0][0].data.description);
      expect(description).toContain('## 決定事項（調査の判定）');
      expect(description).toContain('監視役だけが書く');
      expect(judged()).toMatchObject({ result: 'adopted' });
      expect(judged()?.splitProposal).toHaveLength(3);
    });
  }
});
