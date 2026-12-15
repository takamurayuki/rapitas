/**
 * criteria-autofix.test
 *
 * The first layer of the check before a task starts (#1561): the writing
 * mistakes with a record of failed runs behind them are rewritten into a
 * fixed form, without a person, before any tokens are spent.
 */
import { describe, it, expect } from 'bun:test';
import { scanNamedTests } from '../agents/verification/named-tests';
import { findCriterionIssues } from '../assistant/criteria-rules';
import { autoFixCriteria, UNCHANGED_ROUTE_CRITERION } from './criteria-autofix';

const spec = (acceptanceCriteria: string[], title = 'ログに理由を残す') => ({
  title,
  description: null,
  acceptanceCriteria,
  scanNamedTests,
});

// Per kind of result the agent cannot get, the check it runs instead.
const CI_CLAUSE =
  '（確かめ方: CI が走らせる検査のうち、変更したファイルに関わる lint と型検査、変更したファイルのテストと直接 import するテストを作業中に実行し、コマンドと結果を verify.md に書く。CI の実際の結果は、確認してほしいこととして verify.md に書く）';
const STATE_CLAUSE =
  '（確かめ方: マージ後や本番の状態を入力として差し替え、その振る舞いを担う関数を呼ぶユニットテストを足し、テストファイル名と差し替えた値を verify.md に書く。実際の状態は、確認してほしいこととして verify.md に書く）';
const SCOPED =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルのうち、変更前から落ちていないもの';

// 2026-11-28: moving such a criterion out removed the core of task 1600.
describe('a criterion the agent cannot reach (#1280, #1283)', () => {
  it('is kept, with how to check it added', () => {
    const out = autoFixCriteria(spec(['dev-pull.test.cjs が通る', 'CI がすべて緑になる']));
    const after = `CI がすべて緑になる${CI_CLAUSE}`;
    expect(out.acceptanceCriteria).toEqual(['dev-pull.test.cjs が通る', after]);
    expect(out.changes).toEqual([{ rule: 'unreachable', before: 'CI がすべて緑になる', after }]);
  });

  // The class the diff review found: each kind gets a check the agent can
  // run, the warning is kept, and a second pass adds nothing.
  it.each([
    ['CI がすべて緑になる', CI_CLAUSE],
    ['CI が通る', CI_CLAUSE],
    ['GitHub Actions がすべて緑になる', CI_CLAUSE],
    ['push 後に Lint Code ジョブが通る', CI_CLAUSE],
    ['マージ後に本番で動く', STATE_CLAUSE],
    ['PR がマージされた後に本番で動作する', STATE_CLAUSE],
    ['デプロイ後に画面が表示される', STATE_CLAUSE],
    ['レビューで承認される', STATE_CLAUSE],
  ])('%s gets the check for its kind, once, and stays warned', (text, clause) => {
    const once = autoFixCriteria(spec([text]));
    expect(once.acceptanceCriteria).toEqual([`${text}${clause}`]);
    const codes = findCriterionIssues(once.acceptanceCriteria[0], 'jury').map((i) => i.code);
    expect(codes).toContain('unreachable');
    expect(codes).not.toContain('whole_suite');
    expect(codes).not.toContain('negation_only');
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
    expect(once.acceptanceCriteria).toEqual([`CI で${SCOPED}が通る${CI_CLAUSE}`]);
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

// #1724: names listed with 、 were refused after the first, so no test ran.
describe('test file names listed in one word (#1724)', () => {
  const fixed = (text: string) => autoFixCriteria(spec([text]));

  it('quotes each of three comma-listed names, once', () => {
    const before = 'services/intake/a.test.ts、services/intake/b.test.ts、c.test.ts が通る';
    expect(scanNamedTests([before]).rejected).toHaveLength(1);
    const after = '`services/intake/a.test.ts` / `services/intake/b.test.ts` / `c.test.ts` が通る';
    const once = fixed(before);
    expect(once.acceptanceCriteria).toEqual([after]);
    expect(once.changes).toEqual([{ rule: 'unquoted_test_names', before, after }]);
    expect(scanNamedTests([after]).rejected).toEqual([]);
    expect(scanNamedTests([after]).names).toEqual([
      'services/intake/a.test.ts',
      'services/intake/b.test.ts',
      'c.test.ts',
    ]);
    expect(fixed(after).changes).toEqual([]);
  });

  it.each([
    ['already quoted one by one', '`a.test.ts` / `b.test.ts` が通る'],
    ['no test file name', '一覧、詳細、設定の画面が開く'],
    ['one name with nothing refused', 'a.test.ts が通る'],
    ['a name that would be shortened', 'bad,ok.test.cjs が通る'],
    ['a path that would be shortened', 't/bad,ok.test.cjs が通る'],
    ['a name joined to Japanese', 'テストa.test.ts が通る'],
    ['a shortened name after a sound one', 'a.test.ts、bad,ok.test.cjs が通る'],
    ['one part of the list cannot be fixed', 'a.test.ts、b.test.ts、テストc.test.ts が通る'],
    ['a relative prefix', './a.test.ts、b.test.ts が通る'],
    ['an unpaired backtick', '`a.test.ts、b.test.ts が通る'],
    ['quoted with 「」', '「a.test.ts、b.test.ts」と書くと拒まれる'],
    ['quoted with 『』', '『a.test.ts、b.test.ts』と書くと拒まれる'],
    ['joined with と', 'a.test.tsとb.test.ts が通る'],
    ['joined with ・', 'a.test.ts・b.test.ts が通る'],
    ['an empty criterion', ''],
  ])('leaves a criterion alone: %s', (_case, text) => {
    const out = fixed(text);
    expect(out.acceptanceCriteria).toEqual([text]);
    expect(out.changes).toEqual([]);
  });

  it.each([
    ['`a.test.ts`、b.test.ts、c.test.ts が通る', '`a.test.ts` / `b.test.ts` / `c.test.ts` が通る'],
    ['（a.test.ts、b.test.ts）が通る', '（`a.test.ts` / `b.test.ts`）が通る'],
    ['`a.test.ts、b.test.ts` が通る', '`a.test.ts` / `b.test.ts` が通る'],
    ['a.test.ts， b.test.ts,c.test.ts が通る', '`a.test.ts` / `b.test.ts` / `c.test.ts` が通る'],
    [
      '「x.test.ts、y.test.ts」ではなく a.test.ts、b.test.ts が通る',
      '「x.test.ts、y.test.ts」ではなく `a.test.ts` / `b.test.ts` が通る',
    ],
  ])('rewrites %s', (before, after) => {
    expect(fixed(before).acceptanceCriteria).toEqual([after]);
    expect(fixed(after).changes).toEqual([]);
  });

  it('runs after the whole-suite rule and keeps the other commas', () => {
    const out = fixed('services/a.test.ts、services/b.test.ts を直し、全テストが通る');
    expect(out.changes.map((c) => c.rule)).toEqual(['whole_suite', 'unquoted_test_names']);
    expect(out.acceptanceCriteria[0]).toStartWith(
      '`services/a.test.ts` / `services/b.test.ts` を直し、',
    );
    expect(fixed(out.acceptanceCriteria[0]).changes).toEqual([]);
  });
});
