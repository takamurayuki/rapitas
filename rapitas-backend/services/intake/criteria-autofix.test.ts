/**
 * criteria-autofix.test
 *
 * The first layer of the check before a task starts (#1561): the writing
 * mistakes with a record of failed runs behind them are rewritten into a
 * fixed form, without a person, before any tokens are spent.
 */
import { describe, it, expect } from 'bun:test';
import { findCriterionIssues } from '../assistant/criteria-rules';
import { autoFixCriteria, UNCHANGED_ROUTE_CRITERION } from './criteria-autofix';

const spec = (acceptanceCriteria: string[], title = 'ログに理由を残す') => ({
  title,
  description: null,
  acceptanceCriteria,
});

const CHECK_CLAUSE =
  '（確かめ方: 該当する関数のユニットテストで示し、作業中に得られない結果は待たない）';
const SCOPED =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルのうち、変更前から落ちていないもの';

// 2026-11-28: moving such a criterion out removed the core of task 1600.
describe('a criterion the agent cannot reach (#1280, #1283)', () => {
  it('is kept, with how to check it added', () => {
    const out = autoFixCriteria(spec(['dev-pull.test.cjs が通る', 'CI がすべて緑になる']));
    const after = `CI がすべて緑になる${CHECK_CLAUSE}`;
    expect(out.acceptanceCriteria).toEqual(['dev-pull.test.cjs が通る', after]);
    expect(out.changes).toEqual([{ rule: 'unreachable', before: 'CI がすべて緑になる', after }]);
  });

  it('adds nothing the second time', () => {
    const once = autoFixCriteria(spec(['CI が通る', 'マージ後に本番で動く']));
    expect(once.acceptanceCriteria).toEqual([
      `CI が通る${CHECK_CLAUSE}`,
      `マージ後に本番で動く${CHECK_CLAUSE}`,
    ]);
    expect(autoFixCriteria(spec(once.acceptanceCriteria)).changes).toEqual([]);
  });
});

describe('a criterion that asks a whole suite to pass (#1498)', () => {
  it('has the clause appended when only a named run is asked to pass', () => {
    const out = autoFixCriteria(spec(['`node --test dev-pull.test.cjs` がすべて成功する']));
    expect(out.acceptanceCriteria[0]).toContain('変更したファイルを直接 import しているテスト');
    expect(out.changes[0]).toMatchObject({ rule: 'whole_suite' });
    expect(autoFixCriteria(spec(out.acceptanceCriteria)).changes).toEqual([]);
  });

  it.each([
    '変更前に通っていたテストがすべて通る',
    '変更前に通っていたテストが変更後もすべて通る',
    'すべてのテストが通る',
    '全テストが通る',
  ])('%s is replaced by the scoped wording, once', (text) => {
    const once = autoFixCriteria(spec([text]));
    expect(once.acceptanceCriteria).toEqual([`${SCOPED}が通る`]);
    expect(findCriterionIssues(once.acceptanceCriteria[0], 'jury')).toEqual([]);
    expect(autoFixCriteria(spec(once.acceptanceCriteria)).changes).toEqual([]);
  });

  it('applies both rules to one criterion', () => {
    const once = autoFixCriteria(spec(['CI で全テストが通る']));
    expect(once.acceptanceCriteria).toEqual([`CI で${SCOPED}が通る${CHECK_CLAUSE}`]);
    expect(once.changes.map((c) => c.rule)).toEqual(['whole_suite', 'unreachable']);
    expect(autoFixCriteria(spec(once.acceptanceCriteria)).changes).toEqual([]);
  });

  it.each([
    '「全テストが通る」に置き換えが起きることをテストで示す',
    '追加した全テストが通る',
    '新しく足した dev-pull.test.cjs のテストがすべて通る',
  ])('leaves %s alone', (text) => {
    expect(autoFixCriteria(spec([text])).acceptanceCriteria).toEqual([text]);
  });

  it('changes nothing for an empty list', () => {
    expect(autoFixCriteria(spec([]))).toEqual({ acceptanceCriteria: [], changes: [] });
  });
});

describe('a report with no "nothing to change" ending (#1244)', () => {
  it('gets one', () => {
    const out = autoFixCriteria(spec(['結果を表にまとめる'], 'ログイン処理を監査する'));
    expect(out.acceptanceCriteria).toEqual(['結果を表にまとめる', UNCHANGED_ROUTE_CRITERION]);
    expect(out.changes.map((c) => c.rule)).toEqual(['no_unchanged_route']);
  });
});

describe('what is left alone', () => {
  it('changes nothing in a sound spec', () => {
    const out = autoFixCriteria(
      spec(['GET /tasks?q=abc が該当タスクを返す（確認方法: tasks.test.ts）']),
    );
    expect(out.changes).toEqual([]);
  });

  // Not yet backed by failed runs: left to the AI review (layer 2).
  it('does not rewrite a criterion only missing a check method, or a bare "does not"', () => {
    const out = autoFixCriteria(spec(['検索機能を実装する', 'エラーを表示しないこと']));
    expect(out.changes).toEqual([]);
  });

  it('is idempotent: a fixed spec has nothing more to fix', () => {
    const once = autoFixCriteria(
      spec(['CI が通る', '既存のテストが全件パスする'], '依存を監査する'),
    );
    const twice = autoFixCriteria({ ...spec(once.acceptanceCriteria, '依存を監査する') });
    expect(twice.changes).toEqual([]);
  });
});
