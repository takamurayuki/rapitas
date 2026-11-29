/**
 * workflow-implementer-constraints-prompt — failed self-verify checks go back
 * to the implementer (task 1602)
 */
import { describe, expect, test } from 'bun:test';
import { buildImplementerConstraints } from './workflow-implementer-constraints-prompt';

describe('buildImplementerConstraints failed-check rule', () => {
  test('ja: fix every failing check using its hints, re-run, finish only on ok:true', () => {
    const text = buildImplementerConstraints(1602, 'ja');
    expect(text).toContain('落ちた検査をすべて直してから自己検証をやり直し');
    expect(text).toContain('`failureFiles`');
    expect(text).toContain('`gateMessage`');
    expect(text).toContain('`fixHint`');
    expect(text).toContain('`ok:true` になってから終えて');
    expect(text).toContain('3回やり直しても通らない場合だけ');
  });

  test('en: the same rule in English', () => {
    const text = buildImplementerConstraints(1602, 'en');
    expect(text).toContain('fix every failed check before re-running self-verification');
    expect(text).toContain('`failureFiles`');
    expect(text).toContain('`gateMessage`');
    expect(text).toContain('`fixHint`');
    expect(text).toContain('finish only once it returns `ok:true`');
    expect(text).toContain('Only if it still fails after 3 re-runs');
  });
});

// Task 1583: the server holds the handoff until the self-check is recorded, so
// the implementer is told the endpoint, the body shape and what to do when stuck.
describe('buildImplementerConstraints self-check rule (task 1583)', () => {
  test.each(['ja', 'en'] as const)(
    '%s: names the endpoint, body fields, ready loop and the question fallback',
    (l) => {
      const text = buildImplementerConstraints(1583, l);
      expect(text).toContain('http://127.0.0.1:3001/workflow/tasks/1583/self-check');
      for (const field of [
        '"runId"',
        '"rows"',
        '"dismissals"',
        '"notApplicable"',
        '"tests"',
        'scenarioRows',
        'findings',
      ])
        expect(text).toContain(field);
      expect(text).toContain('ready');
      expect(text).toContain('`fixed`');
      expect(text).toContain('question.md');
      expect(text).toContain('execution_continuation');
    },
  );
});

// Task 1587: the self-review is a one-off panel whose findings are carried over.
describe('buildImplementerConstraints panel description (task 1587)', () => {
  test.each([
    [
      'ja',
      [
        '観点の違う軽いモデル',
        '上位モデルが束ね',
        '1タスクにつき1回',
        'モデルを呼ばず',
        '指摘のファイルが変われば解消',
        '全件',
        '合否は決めません',
      ],
    ],
    [
      'en',
      [
        'small models with different lenses',
        'bundled by a higher model',
        'once per task',
        'calls no model',
        'resolved once its file changes',
        'every dismissal',
        'decides nothing',
      ],
    ],
  ] as const)('%s explains panel, carry-over and dismissal', (language, phrases) => {
    const text = buildImplementerConstraints(1587, language);
    for (const phrase of phrases) expect(text).toContain(phrase);
  });
});

// Task 1583 F2: an edit during the check leaves the run unconfirmed and holds the task.
describe('buildImplementerConstraints no-edit-during-check rule (task 1583)', () => {
  test.each(['ja', 'en'] as const)('%s tells not to edit while run-verification runs', (l) => {
    const text = buildImplementerConstraints(1583, l);
    expect(text).toContain('inputs_changed_during_check');
    expect(text).toContain(
      l === 'ja'
        ? '実行中はコードを書き換えない'
        : 'Do not edit code while run-verification is running',
    );
  });
});
