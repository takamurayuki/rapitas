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

// Task 1743: edge cases found mid-implementation become follow-ups instead of stops.
describe('buildImplementerConstraints edge-case rule (task 1743)', () => {
  test.each([
    [
      'ja',
      [
        '次のいずれかに当たるときだけ',
        '受入条件を満たせない',
        '保護パスかスキーマに触れる必要がある',
        '運用者の作業が必要',
      ],
    ],
    [
      'en',
      [
        'only when one of these applies',
        'an acceptance criterion cannot be met',
        'a protected path or the schema must be touched',
        'operator action is required',
      ],
    ],
  ] as const)('%s: limits edge-case questions to three conditions', (language, phrases) => {
    const text = buildImplementerConstraints(1743, language);
    for (const phrase of phrases) expect(text).toContain(phrase);
  });

  test.each([
    ['ja', '最終サマリにも「残課題」として書いて、実装を続けて'],
    ['en', 'record it as a follow-up in your final summary, and continue implementing'],
  ] as const)('%s: files a concern, records it and continues', (language, phrase) => {
    const text = buildImplementerConstraints(1743, language);
    expect(text).toContain('http://127.0.0.1:3001/concerns');
    expect(text).toContain('"originTaskId":1743');
    expect(text).toContain(phrase);
  });

  test.each([
    [
      'ja',
      [
        '例外（これまでどおり残る質問の経路）',
        'ラピの答えが得られなければ question.md で質問してください',
        'question.md で計画の改訂を求めてください',
      ],
    ],
    [
      'en',
      [
        'existing question paths that remain',
        'only if no answer comes from Rapi, ask via question.md before finishing',
        'request a plan revision via question.md',
      ],
    ],
  ] as const)('%s: keeps the two existing question paths as exceptions', (language, phrases) => {
    const text = buildImplementerConstraints(1743, language);
    for (const phrase of phrases) expect(text).toContain(phrase);
  });

  test.each([
    [
      'ja',
      ['受入条件と plan の項目は残課題にできません', '再送や質問はせず', '端のケースの懸念の起票'],
    ],
    [
      'en',
      [
        'Those can never become follow-ups',
        'do not retry or ask',
        'filing edge-case concerns via `POST /concerns`). Final verification',
      ],
    ],
  ] as const)(
    '%s: bounds the scope, handles filing failure and allows the concern call',
    (language, phrases) => {
      const text = buildImplementerConstraints(1743, language);
      for (const phrase of phrases) expect(text).toContain(phrase);
    },
  );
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

// Task 1605: ask ラピ first, and write question.md only when no answer comes.
describe('buildImplementerConstraints ask-Rapi-first rule (task 1605)', () => {
  test.each([
    ['ja', 'まずラピに聞き', /ラピの答えが得られなければ question\.md/],
    ['en', 'ask Rapi first', /only if no answer comes from Rapi[^\n]*question\.md/],
  ] as const)(
    '%s: names the endpoint, the polling and the fallback',
    (language, first, fallback) => {
      const text = buildImplementerConstraints(1605, language);
      expect(text).toContain('http://127.0.0.1:3001/workflow/tasks/1605/ask-rapi');
      expect(text).toContain(first);
      expect(text).toMatch(fallback);
      for (const part of [
        '"question"',
        'execution_continuation',
        '`pending`',
        '13',
        'answer.selections',
        '`askId`',
      ])
        expect(text).toContain(part);
      expect(text).toContain(language === 'ja' ? '1回の実行で3回まで' : 'at most 3 times per run');
    },
  );

  test.each([
    ['ja', 'ラピ'],
    ['en', 'Rapi'],
  ] as const)(
    '%s: every line that mentions question.md also mentions ラピ (no stale rule left)',
    (language, name) => {
      const lines = buildImplementerConstraints(1605, language)
        .split('\n')
        .filter((l) => l.includes('question.md'));
      expect(lines.length).toBeGreaterThan(5);
      expect(lines.filter((l) => !l.includes(name))).toEqual([]);
    },
  );

  test.each([
    ['ja', 'どうしても直せない場合は、終える前に question.md で質問してください'],
    ['en', 'If you cannot clear it, ask via question.md before finishing'],
  ] as const)('%s: the old "go straight to question.md" wording is gone', (language, old) => {
    expect(buildImplementerConstraints(1605, language)).not.toContain(old);
  });

  test.each(['ja', 'en'] as const)(
    '%s: the ask-rapi call is in the allowed API list',
    (language) => {
      const text = buildImplementerConstraints(1605, language);
      const allowed = text
        .split('\n')
        .find((l) =>
          l.includes(
            language === 'ja' ? '自己検証 API**（' : 'except for the self-verification API',
          ),
        );
      expect(allowed).toContain('/workflow/tasks/:id/ask-rapi');
    },
  );
});

// A commit made after the self-check changes the fingerprint, so the handoff was
// held as `stale_self_verification` although no code had changed.
describe('buildImplementerConstraints commit-after-ready rule', () => {
  test('ja: commit before self-verification and change nothing after ready', () => {
    const text = buildImplementerConstraints(2134, 'ja');
    expect(text).toContain('コミットするなら自己検証の前に済ませ');
    expect(text).toContain('`ready:true` のあとは編集もコミットもせずに終えて');
  });

  test('en: the same rule in English', () => {
    const text = buildImplementerConstraints(2134, 'en');
    expect(text).toContain('If you commit, commit before self-verification');
    expect(text).toContain('after `ready:true`, neither edit nor commit');
  });
});

// Task 2153: the self-verification wait is one GET with `waitSeconds`, not a
// 10-second sleep per turn. The ask-rapi wait is a different window and keeps
// its own wording, so only the self-verification lines are inspected.
describe('implementer constraints use waitSeconds in ja and en', () => {
  const selfVerifyLines = (text: string, language: 'ja' | 'en') =>
    text
      .split('\n')
      .filter((line) =>
        language === 'ja'
          ? line.includes('run-verification') || line.includes('自己検証の結果は表で待つ')
          : line.includes('run-verification') || line.includes('Wait for the self-verification'),
      )
      .join('\n');

  test.each(['ja', 'en'] as const)('%s: no sleep 10 loop, waitSeconds GET instead', (l) => {
    const text = buildImplementerConstraints(2153, l);
    const lines = selfVerifyLines(text, l);
    expect(lines).not.toMatch(/sleep 10/i);
    expect(lines).not.toMatch(l === 'ja' ? /10秒|90回/ : /10 seconds|90 times|90 polls/);
    expect(lines).toContain('waitSeconds=90');
    expect(lines).toContain('--max-time 110');
    expect(lines).toContain('<pollUrl>?waitSeconds=90');
  });

  test.each(['ja', 'en'] as const)('%s: keeps 900 seconds and the no-POST-resend rule', (l) => {
    const lines = selfVerifyLines(buildImplementerConstraints(2153, l), l);
    expect(lines).toContain(l === 'ja' ? '900秒' : '900 seconds');
    expect(lines).toContain(l === 'ja' ? '再送は禁止' : 'do NOT re-send the POST');
    expect(lines).toContain(l === 'ja' ? '時間切れで中断' : 'cut off by a timeout');
  });

  test.each(['ja', 'en'] as const)('%s: leaves the ask-rapi 10-second wait alone', (l) => {
    const text = buildImplementerConstraints(2153, l);
    const askRapi = text.split('\n').filter((line) => line.includes('pollUrl>`'));
    expect(askRapi.join('\n')).toContain(l === 'ja' ? '10秒の sleep' : 'sleeps 10 seconds');
  });
});

// Task 2195: an implementer redirected the poll result to `../../.wf-v2.json` and the primary
// guard denied it. The poll answer is read from stdout, so no output file is needed.
describe('buildImplementerConstraints result retrieval output (task 2195)', () => {
  test('constraints prompt ja and en both prefer stdout and forbid parent-relative output paths', () => {
    for (const l of ['ja', 'en'] as const) {
      const text = buildImplementerConstraints(2195, l);
      expect(text).toContain('.wf-verify-<runId>.json');
      expect(text).not.toMatch(/>\s*\.\.\//);
      expect(text).not.toContain('ローカルファイルを作る場合');
      expect(text).not.toContain('If you keep a local file');
    }
    expect(buildImplementerConstraints(2195, 'ja')).toContain('標準出力');
    expect(buildImplementerConstraints(2195, 'en')).toContain('stdout');
  });

  test('POST re-send prohibition is kept', () => {
    expect(buildImplementerConstraints(2195, 'ja')).toContain('POSTで繰り返し送る行為');
    expect(buildImplementerConstraints(2195, 'en')).toContain('Repeatedly POSTing');
  });
});
