/**
 * status-intent tests
 *
 * The rule layer that decides status, reply, operate, change and create
 * before any model sees the sentence. Table-driven over the sentences the
 * task names, plus the wording variants a person actually types.
 */
import { describe, expect, test } from 'bun:test';
import { classifyByRule, isNoteRequest, taskIdsIn } from './status-intent';

describe('ノート依頼の表', () => {
  test.each([
    'パイプライン処理を図で解説してノートにまとめて',
    '図を使って解説して、ノートに教材としてまとめて',
    'これを教材にして',
    'CI の仕組みをノートにまとめて',
    '依存注入を図で解説してノートにまとめて',
    'これをノートにして',
    'ノートを作って',
    '教材を作成してください',
    '教材としてまとめて',
    '図や表で分かりやすく…ではなくノートに図入りでまとめて！',
    'ノートにまとめてほしい？',
    'これをノートに書き出しておいて',
    // Negation and quoting are for the model to judge, not for a rule.
    'ノートにまとめてほしくない',
    'ノートにまとめてもらわなくていい',
    'ノートにして とは言っていない',
    'ノートにまとめて、とは頼んでいない',
    '「ノートにまとめて」と書いてある所を探して',
    'ノートにまとめてくださいと言われた件を調べて',
    'ノートにまとめてほしいわけではない',
    'ノートにまとめる機能を追加したい',
    'ノートにしてある内容を探して',
    '1600 のノート機能はなぜ止まっている？',
    'ﾉｰﾄにまとめて',
  ])('%s → ノート', (text) => {
    expect(isNoteRequest(text)).toBe(true);
  });

  test.each([
    'このタスクを作って',
    'ノートにまとめる機能を作るタスクを起票して',
    '1600 の枠を空けてノートにまとめて',
    '1588 の質問に答えてノートにして',
    '優先度を上げてノートにまとめて',
    'アイデアを整理して',
    '',
  ])('%s → ノートではない', (text) => {
    expect(isNoteRequest(text)).toBe(false);
  });

  test('規則の戻り値は変わらない', () => {
    expect(classifyByRule('CI の状況をノートにして')).toMatchObject({ intent: 'status' });
    expect(classifyByRule('これを教材にして')).toBeNull();
  });
});

describe('classifyByRule', () => {
  const cases: Array<[string, Record<string, unknown> | null]> = [
    ['いま何が動いている？', { intent: 'status', focus: 'running' }],
    ['今何が動いてる?', { intent: 'status', focus: 'running' }],
    ['現在のタスクの状況は', { intent: 'status', focus: 'running' }],
    ['1600 はなぜ止まっている？', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['#1600の状況は？', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['１６００はなぜ止まってるの', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['1600 は何してる？', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['#1600 はいま何をしていますか', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['1600 はなにをやってる', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['1600 は何に詰まってる？', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['1600 は何してます？', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['1600 は何してた？', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['1600 は何をしていた', { intent: 'status', focus: 'task', taskId: 1600 }],
    ['何してる？', null],
    ['回答待ちの質問は？', { intent: 'status', focus: 'questions' }],
    ['差し戻しは減っている？', { intent: 'status', focus: 'bounces' }],
    ['CI はどうなった？', { intent: 'status', focus: 'ci' }],
    ['ｃｉの結果は', { intent: 'status', focus: 'ci' }],
    ['1588 の質問に A で答えて', { intent: 'reply', taskId: 1588, key: 'A' }],
    ['1588の質問にＢで回答して', { intent: 'reply', taskId: 1588, key: 'B' }],
    ['推奨で答えて', { intent: 'reply', taskId: null, useRecommended: true }],
    ['1600 を止めて', { intent: 'operate', kind: 'stop', taskId: 1600 }],
    ['1600を停止してください', { intent: 'operate', kind: 'stop', taskId: 1600 }],
    ['1600 の枠を空けて', { intent: 'operate', kind: 'free-slot', taskId: 1600 }],
    [
      '1600 を 1588 に依存させて',
      { intent: 'operate', kind: 'dependency', taskId: 1600, dependsOn: [1588] },
    ],
    ['1600 の優先度を上げて', { intent: 'change' }],
    ['差し戻しを減らすタスクを起票して', { intent: 'create' }],
    ['英語を続けられるようにしたい', null],
    ['アイデアを整理して', null],
    ['', null],
  ];

  for (const [text, expected] of cases) {
    test(`${text || '(empty)'}`, () => {
      const got = classifyByRule(text);
      if (expected === null) expect(got).toBeNull();
      else expect(got).toMatchObject(expected);
    });
  }

  test('a stop request without a task id still routes to operate with no id', () => {
    expect(classifyByRule('止めて')).toMatchObject({
      intent: 'operate',
      kind: 'stop',
      taskId: null,
    });
  });

  test('"止まっている" is a question, never a stop command', () => {
    expect(classifyByRule('1600 は止まっている？')).toMatchObject({
      intent: 'status',
      focus: 'task',
    });
  });
});

describe('URLs in a sentence', () => {
  test('words and numbers inside a URL do not route to a status card', () => {
    expect(classifyByRule('https://example.com/ci/guide を読んで')).toBeNull();
    expect(classifyByRule('https://example.com/posts/1600 はなぜ人気なの')).toBeNull();
    expect(classifyByRule('https://example.com/1600')).toBeNull();
  });

  test('the rest of the sentence still routes, without the URL number as a task', () => {
    expect(classifyByRule('https://example.com/1600 を元に起票して')).toEqual({ intent: 'create' });
    expect(classifyByRule('https://example.com/1600 を止めて')).toMatchObject({
      intent: 'operate',
      kind: 'stop',
      taskId: null,
    });
    expect(taskIdsIn('#1588 の件 https://example.com/1600')).toEqual([1588]);
  });
});
