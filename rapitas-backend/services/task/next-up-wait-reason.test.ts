/**
 * next-up-wait-reason テスト
 *
 * 「次に着手」のまま進まないタスクについて、何を待っているかと、対応が要るかを
 * 決める純粋な判定を、状況ごとのケースの表で固定する（2026-12-06: 1819 が反映待ちで
 * 止まり、その反映は準備の段階で固まった 1806 を待っていたが、画面は「次に着手」だけだった）。
 */
import { describe, expect, test } from 'bun:test';
import {
  PREPARING_STUCK_MS,
  BETWEEN_PHASES_STUCK_MS,
  DISPATCH_STUCK_MS,
  RESTART_WAIT_STUCK_MS,
  decideNextUpWaitReason,
  type NextUpWaitInput,
} from './next-up-wait-reason';
import { POST_SAVE_STUCK_MS, toPostSaveState } from './next-up-post-save';

const NOW = Date.parse('2026-12-06T13:30:00Z');
const min = (m: number) => NOW - m * 60_000;

function input(over: Partial<NextUpWaitInput>): NextUpWaitInput {
  return {
    taskId: 1819,
    ownItem: null,
    executingTaskIds: new Set(),
    holders: [],
    slotLimit: 2,
    restartWaitStartedAt: null,
    now: NOW,
    ...over,
  };
}

describe('decideNextUpWaitReason', () => {
  test('returns null while an agent is executing this task', () => {
    expect(
      decideNextUpWaitReason(
        input({
          executingTaskIds: new Set([1819]),
          ownItem: { status: 'running', updatedAt: min(40) },
        }),
      ),
    ).toBeNull();
  });

  test.each([
    {
      name: '枠が埋まっている、相手は作業中 → 待てば進む',
      over: {
        holders: [
          { taskId: 1806, updatedAt: min(50) },
          { taskId: 1820, updatedAt: min(5) },
        ],
        executingTaskIds: new Set([1806, 1820]),
      },
      kind: 'slot_full',
      blocking: [1806, 1820],
      needsAction: false,
    },
    {
      name: '枠が埋まっている、相手の1つが準備中のまま固まっている → 対応が要る',
      over: {
        holders: [
          { taskId: 1806, updatedAt: min(PREPARING_STUCK_MS / 60_000 + 1) },
          { taskId: 1820, updatedAt: min(5) },
        ],
        executingTaskIds: new Set([1820]),
      },
      kind: 'slot_full',
      blocking: [1806, 1820],
      needsAction: true,
    },
    {
      name: '反映待ちで開始を控えている、相手は作業中 → 待てば進む',
      over: {
        ownItem: { status: 'queued', updatedAt: min(3) },
        holders: [{ taskId: 1806, updatedAt: min(3) }],
        executingTaskIds: new Set([1806]),
        restartWaitStartedAt: min(4),
      },
      kind: 'restart_wait',
      blocking: [1806],
      needsAction: false,
    },
    {
      // 2026-12-06 22:19〜22:25 の実例: 反映待ちが、AgentExecution の無い 1806 だけを待っていた
      name: '反映待ちが、準備のまま固まった登録だけを待っている → 対応が要る',
      over: {
        ownItem: { status: 'queued', updatedAt: min(25) },
        holders: [{ taskId: 1806, updatedAt: min(PREPARING_STUCK_MS / 60_000 + 1) }],
        restartWaitStartedAt: min(8),
      },
      kind: 'restart_wait',
      blocking: [1806],
      needsAction: true,
    },
    {
      name: '反映待ちが長すぎる → 対応が要る',
      over: {
        holders: [{ taskId: 1806, updatedAt: min(2) }],
        executingTaskIds: new Set([1806]),
        restartWaitStartedAt: min(RESTART_WAIT_STUCK_MS / 60_000 + 1),
      },
      kind: 'restart_wait',
      blocking: [1806],
      needsAction: true,
    },
    {
      name: '自分の登録が動いているがエージェントが無い（準備中）、時間内 → 待てば進む',
      over: { ownItem: { status: 'running', updatedAt: min(2) } },
      kind: 'preparing',
      blocking: [],
      needsAction: false,
    },
    {
      name: '準備中のまま上限を超えた → 対応が要る',
      over: { ownItem: { status: 'running', updatedAt: min(PREPARING_STUCK_MS / 60_000 + 1) } },
      kind: 'preparing',
      blocking: [],
      needsAction: true,
    },
    {
      // 2026-12-07 02:23: 1806 の検証役は 02:16 に終わり、検査・コミットに進んでいたのに
      // 枠を取った 02:02 から数えて「準備中・要対応」と出た。
      name: 'この枠でエージェントが一度終わった後（段階の切り替え中）、時間内 → 待てば進む',
      over: {
        ownItem: { status: 'running', updatedAt: min(21), createdAt: min(21) },
        lastAgentEndedAt: min(7),
      },
      kind: 'between_phases',
      blocking: [],
      needsAction: false,
    },
    {
      name: '段階の切り替え中のまま上限を超えた → 対応が要る',
      over: {
        ownItem: { status: 'running', updatedAt: min(80), createdAt: min(80) },
        lastAgentEndedAt: min(BETWEEN_PHASES_STUCK_MS / 60_000 + 1),
      },
      kind: 'between_phases',
      blocking: [],
      needsAction: true,
    },
    {
      name: '前の枠で終わったエージェントは数えない（この枠ではまだ準備中）',
      over: {
        ownItem: { status: 'running', updatedAt: min(2), createdAt: min(2) },
        lastAgentEndedAt: min(30),
      },
      kind: 'preparing',
      blocking: [],
      needsAction: false,
    },
    {
      name: '計画の承認待ち → 対応が要る',
      over: { ownItem: { status: 'waiting_approval', updatedAt: min(1) } },
      kind: 'awaiting_approval',
      blocking: [],
      needsAction: true,
    },
    {
      name: '枠は空いているが、まだ動き出していない（重なりの確認など）、時間内 → 待てば進む',
      over: { ownItem: { status: 'queued', updatedAt: min(3) } },
      kind: 'dispatch_pending',
      blocking: [],
      needsAction: false,
    },
    {
      name: '枠は空いているのに、上限を超えて動き出さない → 対応が要る',
      over: { ownItem: { status: 'queued', updatedAt: min(DISPATCH_STUCK_MS / 60_000 + 1) } },
      kind: 'dispatch_pending',
      blocking: [],
      needsAction: true,
    },
    {
      name: '登録も無く、枠も空いていて、反映待ちでもない → 理由不明',
      over: {},
      kind: 'unknown',
      blocking: [],
      needsAction: false,
    },
  ])('$name', ({ over, kind, blocking, needsAction }) => {
    const reason = decideNextUpWaitReason(input(over as Partial<NextUpWaitInput>));
    expect(reason?.kind).toBe(kind as never);
    expect(reason?.blockingTaskIds).toEqual(blocking);
    expect(reason?.needsAction).toBe(needsAction);
  });

  test('reports when the wait began as an ISO string', () => {
    const reason = decideNextUpWaitReason(
      input({ holders: [{ taskId: 1806, updatedAt: min(1) }], restartWaitStartedAt: min(4) }),
    );
    expect(reason?.since).toBe(new Date(min(4)).toISOString());
  });

  test('the restart wait outranks a full slot', () => {
    const reason = decideNextUpWaitReason(
      input({
        holders: [
          { taskId: 1806, updatedAt: min(1) },
          { taskId: 1820, updatedAt: min(1) },
        ],
        executingTaskIds: new Set([1806, 1820]),
        restartWaitStartedAt: min(2),
      }),
    );
    expect(reason?.kind).toBe('restart_wait');
  });
});

describe('decideNextUpWaitReason: 検証の保存後の処理', () => {
  const saved = (cause: string, at: number = min(11)) =>
    toPostSaveState(1819, { cause, createdAt: new Date(at) });
  const decide = (over: Partial<NextUpWaitInput>) =>
    decideNextUpWaitReason(input({ postSave: saved('file_saved:verify'), ...over }));

  test.each([
    ['file_saved:verify', 'pending'],
    ['verify_review_admitted', 'checking'],
    ['verifier_eligibility_deferred', 'pending'],
    ['verifier_eligibility_settled', 'pending'],
  ])('保存後: 対象の遷移 %s', (cause, reviewStage) => {
    expect(decide({ postSave: saved(cause) })).toEqual({
      kind: 'post_save',
      reviewStage: reviewStage as 'pending' | 'checking',
      blockingTaskIds: [],
      since: new Date(min(11)).toISOString(),
      needsAction: false,
    });
  });

  test('保存後: 項目が無くても検査中', () => {
    expect(decide({ ownItem: null })?.kind).toBe('post_save');
  });

  test('保存後の遷移が無ければ理由不明のまま', () => {
    expect(toPostSaveState(1819, null)).toBeNull();
    expect(toPostSaveState(1819, { cause: null, createdAt: new Date(min(1)) })).toBeNull();
    expect(decide({ postSave: null })?.kind).toBe('unknown');
  });

  test('保存後: running の項目でも段階の切り替えより優先', () => {
    const reason = decide({
      ownItem: { status: 'running', updatedAt: min(21), createdAt: min(21) },
      lastAgentEndedAt: min(12),
    });
    expect(reason?.kind).toBe('post_save');
  });

  test('保存後: queued は着手前の確認中', () => {
    expect(decide({ ownItem: { status: 'queued', updatedAt: min(3) } })?.kind).toBe(
      'dispatch_pending',
    );
  });

  test('保存後: 承認待ちが優先', () => {
    expect(decide({ ownItem: { status: 'waiting_approval', updatedAt: min(1) } })?.kind).toBe(
      'awaiting_approval',
    );
  });

  test.each(['verify_awaiting_required_merge', 'verify_passed_awaiting_ci', 'publish_outage_wait'])(
    '次の遷移 %s で保存後の表示が外れる',
    (cause) => {
      expect(saved(cause)).toBeNull();
      expect(decide({ postSave: saved(cause) })?.kind).toBe('unknown');
    },
  );

  test('保存後: 30分ちょうどは要対応にしない', () => {
    expect(POST_SAVE_STUCK_MS).toBe(30 * 60_000);
    const reason = decide({ postSave: saved('file_saved:verify', NOW - POST_SAVE_STUCK_MS) });
    expect(reason?.needsAction).toBe(false);
  });

  test('保存後: 30分を超えたら要対応', () => {
    const reason = decide({ postSave: saved('file_saved:verify', NOW - POST_SAVE_STUCK_MS - 1) });
    expect(reason).toMatchObject({ kind: 'post_save', needsAction: true });
  });

  test('保存後: 実行中は理由を出さない', () => {
    expect(decide({ executingTaskIds: new Set([1819]) })).toBeNull();
  });
});
