/**
 * rejection-kind テスト
 *
 * 受入条件1: cause と理由の文言を入力にしたケースの表で、種類の分け方を固定する。
 */
import { describe, expect, it } from 'bun:test';
import { classifyRejection, isTargetRow, parseMeta, reasonText } from './rejection-kind';
import type { RejectionKind } from './rejection-kind';

type Case = [name: string, cause: string, metadata: unknown, kind: RejectionKind];

const CASES: Case[] = [
  [
    '競合の cause',
    'auto_merge_conflict_filed',
    { reason: 'filed conflict task #1529' },
    'merge_conflict',
  ],
  ['develop との競合', 'verify_repair', { reason: 'develop との競合が残る' }, 'merge_conflict'],
  ['merge conflict', 'ci_repair', { reason: 'Merge conflict in a.ts' }, 'merge_conflict'],
  [
    '競合状態は並行処理の指摘',
    'verify_repair',
    { reason: '差分レビュー不合格: develop の取得で競合状態が起きる' },
    'diff_review',
  ],
  [
    '決定との食い違い',
    'plan_critic_failed',
    { reasons: ['計画が以前の決定との食い違いを含む'] },
    'decision_mismatch',
  ],
  [
    '制約違反',
    'verify_repair',
    { reason: '制約「保護パスは触らない」に違反している' },
    'decision_mismatch',
  ],
  ['範囲の膨張 cause', 'plan_growth_hold', { reason: 'replan_limit' }, 'scope_growth'],
  ['計画外の変更', 'verify_repair', { reason: '計画外のファイルを変更している' }, 'scope_growth'],
  [
    '差分レビューの範囲逸脱',
    'adversarial_review_failed',
    { reasons: ['起動スクリプトと無関係な機能が混入している'] },
    'scope_growth',
  ],
  ['CI の直し', 'ci_repair', { failedChecks: ['Lint Code'] }, 'ci_failure'],
  [
    '検証の自己矛盾',
    'verify_repair',
    { reason: 'verify.md が自己矛盾している' },
    'verify_contradiction',
  ],
  ['環境', 'verify_repair', { reason: 'ポート3001が使用中' }, 'environment'],
  ['計画の欠落', 'verify_repair', { reason: '計画項目が残っている' }, 'plan_gap'],
  [
    '差分レビューの欠落',
    'verify_repair',
    { reason: '差分レビュー不合格: 処理が未追加' },
    'plan_gap',
  ],
  ['差分レビュー', 'verify_repair', { reason: '差分レビュー不合格: 戻り値が誤り' }, 'diff_review'],
  [
    '差分レビュー行の理由が汎用',
    'adversarial_review_failed',
    { reasons: ['戻り値が誤り'] },
    'diff_review',
  ],
  ['実装の不足', 'verify_repair', { reason: '受入基準1が未達' }, 'implementation_gap'],
  [
    '要件の見直し',
    'requirement_evidence_replan',
    { reason: '原因は現行方針' },
    'requirement_replan',
  ],
  ['要件の打ち切り', 'requirement_replan_budget_exhausted', {}, 'requirement_replan'],
  ['調査の作り直し', 'research_critic_failed', { reasons: ['根拠が薄い'] }, 'research_redo'],
  ['計画の作り直し', 'plan_revision_requested', { instruction: '直す' }, 'plan_redo'],
  ['計画の打ち切り', 'plan_invalid_replan_exhausted', {}, 'plan_redo'],
  ['打ち切り', 'verify_repair_non_convergence', { reason: 'x' }, 'blocked_stop'],
  ['停止の印', 'verify_pr_not_created', { taskStatusTo: 'blocked' }, 'blocked_stop'],
  ['未知の文言', 'verify_repair', { reason: 'よく分からない理由' }, 'other'],
  ['理由が空', 'verify_repair', { reason: '' }, 'other'],
  ['metadata が null', 'verify_repair', null, 'other'],
  ['壊れた metadata', 'verify_repair', '{not json', 'other'],
  // 以下は実データ(2026-12-05)で誤って分類された文言。
  [
    'ゲート定型の自己矛盾は、引用行の「なし」で打ち消されない',
    'verify_repair',
    {
      reason:
        'verify.md self-contradicts: claims all tests pass while body contains failure signals (❌ «F-02 | ❌ 到達不能(入口なし) |»',
    },
    'verify_contradiction',
  ],
  [
    '制約に反しないという否定文は食い違いではない',
    'requirement_evidence_replan',
    { reason: 'これは要件を弱めず、ユーザーの制約にも反しません。' },
    'requirement_replan',
  ],
  [
    '制約に違反しないという否定文は食い違いではない',
    'requirement_evidence_replan',
    { reason: '計画を改めれば、制約にも違反せず解消できる。制約と矛盾しない。' },
    'requirement_replan',
  ],
  [
    'タスク欄の名前のスコープ外は範囲の膨張ではない',
    'requirement_evidence_replan',
    { reason: 'この除外は原文のユーザー制約(スコープ外の項目)によるものではない。' },
    'requirement_replan',
  ],
  [
    '文字列の metadata',
    'verify_repair',
    JSON.stringify({ reason: '受入基準1が未達' }),
    'implementation_gap',
  ],
];

describe('classifyRejection', () => {
  it.each(CASES)('%s', (_name, cause, metadata, kind) => {
    expect(classifyRejection(cause, parseMeta(metadata))).toBe(kind);
  });
});

describe('isTargetRow', () => {
  it('固定の cause と停止の印だけを数える', () => {
    expect(isTargetRow('verify_repair', {})).toBe(true);
    expect(isTargetRow('plan_growth_hold', {})).toBe(true);
    expect(isTargetRow('anything', { taskStatusTo: 'blocked' })).toBe(true);
    expect(isTargetRow('verify_review_admitted', { reason: 'x' })).toBe(false);
    expect(isTargetRow('plan_decision_checked', {})).toBe(false);
  });
});

describe('reasonText', () => {
  it('reason と reasons[] を結合し、文字列でない要素は捨てる', () => {
    expect(reasonText({ reason: 'a', reasons: ['b', 1, 'c'] })).toBe('a\nb\nc');
    expect(reasonText({})).toBe('');
  });
});
