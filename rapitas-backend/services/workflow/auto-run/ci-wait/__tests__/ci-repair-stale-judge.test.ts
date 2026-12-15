/**
 * ci-repair-stale-judge.test
 *
 * Task 1877: what happens to a CI repair reservation whose PR may have moved on
 * while it held no slot. One row per line of the plan's decision table.
 */
import { describe, expect, test } from 'bun:test';
import {
  classifySettleRefusal,
  judgeStaleLive,
  judgeStaleRecords,
  type StaleLive,
  type StaleRecords,
} from '../ci-repair-stale-judge';

const FAILED = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

const records = (over: Partial<StaleRecords> = {}): StaleRecords => ({
  prNumber: 2041,
  dbPrState: 'open',
  round: { inRound: true, failedHeadSha: FAILED, publish: null },
  isAdmission: true,
  workflowStatus: 'plan_approved',
  ...over,
});

const closedRound = { inRound: false, failedHeadSha: FAILED, publish: null };

const live = (over: Partial<StaleLive> = {}): StaleLive => ({
  prState: 'open',
  head: OTHER,
  headAfterChecks: OTHER,
  checks: [{ name: 'lint', bucket: 'pass' }],
  gates: { required: ['lint'], conditional: ['e2e'] },
  failedChecks: ['lint'],
  failedHeadSha: FAILED,
  pushedSha: null,
  ...over,
});

describe('judgeStaleRecords (DB だけで決まる行)', () => {
  test.each([
    ['PR が無い予約はそのまま取得する', { prNumber: null, dbPrState: null }, 'proceed'],
    ['DB の PR がマージ済み', { dbPrState: 'merged' }, 'merged'],
    ['マージ済みは回の記録より先', { dbPrState: 'merged', round: null }, 'merged'],
    ['回の記録が読めない', { round: null }, 'wait'],
    ['回が閉じた受付', { round: closedRound }, 'round_closed'],
    [
      '回が閉じた verify_done の継続',
      { round: closedRound, isAdmission: false, workflowStatus: 'verify_done' },
      'round_closed',
    ],
    ['回が閉じた実装中の継続', { round: closedRound, isAdmission: false }, 'proceed'],
    ['DB の PR が閉じている', { dbPrState: 'closed' }, 'proceed'],
    ['GitHub を読む必要がある', {}, null],
    ['DB に PR の行が無い', { dbPrState: null }, null],
  ] as const)('%s', (_name, over, expected) => {
    expect(judgeStaleRecords(records(over as Partial<StaleRecords>))).toBe(expected);
  });
});

describe('judgeStaleLive (GitHub を読んだ行)', () => {
  test.each([
    ['PR の状態が読めない', { prState: null }, 'wait'],
    ['GitHub でマージ済み', { prState: 'merged' }, 'merged'],
    ['GitHub で閉じている', { prState: 'closed' }, 'proceed'],
    ['先頭が読めない', { head: null }, 'wait'],
    ['先頭が失敗時のまま', { head: FAILED, headAfterChecks: FAILED }, 'proceed'],
    [
      '先頭がこの回の push',
      { head: PUSHED, headAfterChecks: PUSHED, pushedSha: PUSHED },
      'proceed',
    ],
    ['読み取り中の変化は待ちにする', { headAfterChecks: PUSHED }, 'wait'],
    ['検査が読めない', { checks: null }, 'wait'],
    ['ゲート定義が読めない', { gates: null }, 'wait'],
    ['すべて緑', {}, 'try_settle'],
    ['失敗時の先頭が無ければ検査で判定する', { failedHeadSha: null }, 'try_settle'],
    ['必須が赤', { checks: [{ name: 'lint', bucket: 'fail' }] }, 'proceed'],
    [
      '条件付きが取り消し',
      {
        checks: [
          { name: 'lint', bucket: 'pass' },
          { name: 'e2e', bucket: 'cancel' },
        ],
      },
      'proceed',
    ],
    [
      'CodeQL が赤',
      {
        checks: [
          { name: 'lint', bucket: 'pass' },
          { name: 'CodeQL', bucket: 'fail' },
        ],
      },
      'proceed',
    ],
    ['必須が実行中', { checks: [{ name: 'lint', bucket: 'pending' }] }, 'wait'],
    ['必須が未報告', { checks: [] }, 'wait'],
    [
      '対象外の検査の赤は数えない',
      {
        checks: [
          { name: 'lint', bucket: 'pending' },
          { name: 'advisory', bucket: 'fail' },
        ],
      },
      'wait',
    ],
  ] as const)('%s', (_name, over, expected) => {
    expect(judgeStaleLive(live(over as unknown as Partial<StaleLive>))).toBe(expected);
  });
});

describe('classifySettleRefusal', () => {
  test.each([
    'head_moved_during_read',
    'records_changed',
    'task_changed',
    'queue_changed',
    'write_failed',
    'agent_active',
    'target_unresolved',
    'round_already_closed',
    'pr_head_unreadable',
    'checks_unreadable',
    'worktree_unreadable',
  ])('%s は待つ', (reason) => {
    expect(classifySettleRefusal(reason)).toBe('wait');
  });

  test.each(['task_changes', 'records_invalidated:publish_failed', 'worktree_dirty'])(
    '%s は人に回す',
    (reason) => {
      expect(classifySettleRefusal(reason)).toBe('head_changed');
    },
  );
});
