/**
 * status-intent auto-run tests (nav85)
 *
 * The auto-run wording "自動実行の状況は？" routed to focus=running, and the
 * sentences that share its words but ask for something else: an operation
 * (including imperatives STOP_RE does not catch), filing a task, a numbered
 * task, CI and the waiting questions. Those must keep the route they had, or
 * fall through to the model — never become a running status card.
 */
import { describe, expect, test } from 'bun:test';
import { classifyByRule } from './status-intent';

describe('自動実行の状況確認 → running', () => {
  test.each([
    '自動実行の状況は？',
    '自動実行の状況は',
    '自動実行の状態を教えて',
    '自動実行はどうなってる？',
    '自動実行の進捗は？',
    '自動実行は動いてる？',
    '自動実行は止まっている？',
    'いまの自動実行の状況を見せて',
    '状況はどう？自動実行の',
    '自動実行の状況はどうなっていますか',
    // fix1: the imperative tail check must not turn a plain question away.
    '自動実行の状況を教えてください',
    '自動実行の状況について',
    '自動実行はいまどうなって？',
    '今の自動実行の状況は？',
  ])('%s', (text) => {
    expect(classifyByRule(text)).toEqual({ intent: 'status', focus: 'running', taskId: null });
  });
});

describe('自動実行の語を含むが状況確認ではない文', () => {
  test.each([
    // Imperatives STOP_RE does not catch: they must not be read as a status question.
    '自動実行の状況を見てストップ',
    '自動実行の状況画面を開いて',
    '自動実行の状態を切り替えて',
    '自動実行を再開して状況を教えて',
    '自動実行の状況を見て開始して',
    '自動実行の状態の設定を変えたい',
    '自動実行の状況はどうやって確認するの？',
    // fix1 (review must-fix 2): requests no other rule catches, including the
    // one RUNNING_RE used to take first ("今の…状況").
    '自動実行の状況を見て一時停止',
    '自動実行の状況を見てキャンセル',
    '自動実行の進捗を表示するタスクを作成して',
    '自動実行の進捗を表示するタスクを作成',
    '今の自動実行の状況画面を開いて',
    'いま自動実行で動いているものを一覧にして',
    '自動実行の状況を確認してほしい',
    // Without a status word the wording stays with the model.
    '自動実行って何？',
    '自動実行',
  ])('%s → 規則では決めない（モデルへ）', (text) => {
    expect(classifyByRule(text)).toBeNull();
  });

  test('操作の文は operate のまま', () => {
    expect(classifyByRule('自動実行の状況を見て止めて')).toMatchObject({
      intent: 'operate',
      kind: 'stop',
    });
    expect(classifyByRule('自動実行で動いている 1600 を止めて')).toMatchObject({
      intent: 'operate',
      kind: 'stop',
      taskId: 1600,
    });
    expect(classifyByRule('自動実行の状況を見て 1600 の枠を空けて')).toMatchObject({
      intent: 'operate',
      kind: 'free-slot',
      taskId: 1600,
    });
  });

  test('起票の文は create のまま', () => {
    expect(classifyByRule('自動実行の状況を表示する機能を起票して')).toEqual({ intent: 'create' });
    expect(classifyByRule('自動実行の状態が分かるタスクを作って')).toEqual({ intent: 'create' });
  });

  test('番号つきタスクの文は task のまま', () => {
    expect(classifyByRule('自動実行の 1600 の状況は？')).toEqual({
      intent: 'status',
      focus: 'task',
      taskId: 1600,
    });
    expect(classifyByRule('自動実行で #1601 はなぜ止まっている？')).toEqual({
      intent: 'status',
      focus: 'task',
      taskId: 1601,
    });
  });

  // fix1 (review must-fix 1): TASK_STATUS_RE has no "動いて", so these used to
  // become a running card and lose the task's own answer.
  test.each([
    ['自動実行で #1600 は動いてる？', 1600],
    ['自動実行の 1600 は動いていますか', 1600],
    ['今の自動実行で #1602 は動いてる？', 1602],
  ] as const)('番号つきの「動いて」は task: %s', (text, taskId) => {
    expect(classifyByRule(text)).toEqual({ intent: 'status', focus: 'task', taskId });
  });

  // fix2 (rereview should-fix): a number followed by a unit or counter is an
  // amount, not a task — "10分前から" used to become taskId 10.
  test.each([
    '自動実行は10分前から動いてる？',
    '自動実行は 10 分前から動いてる？',
    '自動実行は2時間前から動いてる？',
    '自動実行は30秒前から動いてる？',
    '自動実行で20件動いてる？',
    '自動実行は3日前から動いてる？',
    '自動実行は2週間動いてる？',
    '自動実行は12ヶ月動いてる？',
    '自動実行は50%動いてる？',
  ])('数量の数値は番号ではない: %s → running', (text) => {
    expect(classifyByRule(text)).toEqual({ intent: 'status', focus: 'running', taskId: null });
  });

  test.each([
    ['自動実行は10分前から #1600 が動いてる？', 1600],
    ['自動実行で #20 は動いてる？', 20],
  ] as const)('数量の後の番号・# つきの番号は task: %s', (text, taskId) => {
    expect(classifyByRule(text)).toEqual({ intent: 'status', focus: 'task', taskId });
  });

  test('CI の文は ci のまま', () => {
    expect(classifyByRule('自動実行の CI の状況は？')).toMatchObject({
      intent: 'status',
      focus: 'ci',
    });
  });

  test('質問の文は questions のまま', () => {
    expect(classifyByRule('自動実行の回答待ちの質問は？')).toMatchObject({
      intent: 'status',
      focus: 'questions',
    });
  });

  test('差し戻しの文は bounces のまま', () => {
    expect(classifyByRule('自動実行の差し戻しの状況は？')).toMatchObject({
      intent: 'status',
      focus: 'bounces',
    });
  });
});

describe('既存の running の文は変わらない', () => {
  test.each(['いま何が動いている？', '現在のタスクの状況は', '実行中のタスクは？'])(
    '%s',
    (text) => {
      expect(classifyByRule(text)).toMatchObject({ intent: 'status', focus: 'running' });
    },
  );
});
