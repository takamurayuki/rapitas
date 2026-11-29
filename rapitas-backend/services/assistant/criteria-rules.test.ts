/**
 * criteria-rules.test
 *
 * The rules for writing a task's completion criteria (#1545). Each rule is
 * one way tasks kept failing: a criterion the agent cannot reach loops the
 * verify step forever, a bare "does not" is met by doing nothing, a
 * criterion with no way to check it is judged by guesswork, and a report
 * with no "nothing to change" ending stops at the no-diff gate.
 */
import { describe, it, expect } from 'bun:test';
import { CRITERIA_RULES_PROMPT, findCriterionIssues, findSpecIssues } from './criteria-rules';

const codes = (text: string) => findCriterionIssues(text, 'jury').map((i) => i.code);

describe('a criterion the agent cannot reach', () => {
  it.each([
    'CI の Fault Injection E2E が 7/7 成功すること',
    'GitHub Actions がすべて緑になる',
    'PR がマージされた後に本番で動作する',
    'デプロイ後にエラーが出ないこと（確認方法: ログ）',
    'push 後に Lint Code ジョブが通る',
  ])('flags %s', (text) => {
    expect(codes(text)).toContain('unreachable');
  });

  it('leaves a local check alone', () => {
    expect(codes('`bun test services/x.test.ts` が通る')).not.toContain('unreachable');
  });
});

describe('a criterion that only says what must not happen', () => {
  it.each(['エラーを表示しないこと', 'スクロールバーが出ない', '既存の API を壊さない'])(
    'flags %s',
    (text) => {
      expect(codes(text)).toContain('negation_only');
    },
  );

  it('accepts a "does not" paired with what happens instead', () => {
    expect(codes('空の一覧ではエラーを出さず、「タスクはありません」と表示する')).not.toContain(
      'negation_only',
    );
  });
});

describe('a criterion with no way to check it', () => {
  it('flags a sentence that names no test, command, file or observable result', () => {
    expect(codes('検索機能を実装する')).toContain('no_check_method');
  });

  it.each([
    'src/app/globals.css の --color-green-500 が oklch(69.6% 0.17 162.48) になる',
    'task-list.test.ts の新しいテストが通る',
    'GET /tasks?q=abc が該当タスクだけを返す',
    '確認方法: `bunx tsc --noEmit` がエラー 0 で終わる',
    '10件表示でも一覧の高さが 980px 以下になる',
  ])('accepts %s', (text) => {
    expect(codes(text)).not.toContain('no_check_method');
  });
});

describe('what only the person checks', () => {
  // The person's checks go to userAcceptanceChecks; none of these rules,
  // which are about what an agent can verify, apply to them.
  it('raises nothing for a criterion the person checks', () => {
    expect(findCriterionIssues('実際に使ってみて迷わない', 'user')).toEqual([]);
  });
});

describe('each issue', () => {
  it('says how to rewrite the criterion', () => {
    for (const issue of findCriterionIssues('CI が通ること', 'jury')) {
      expect(issue.message.length).toBeGreaterThan(0);
      expect(issue.suggestion.length).toBeGreaterThan(0);
    }
  });
});

describe('a task whose deliverable is a report', () => {
  it('asks for a "nothing to change" ending when none is written', () => {
    const issues = findSpecIssues({
      title: 'ログイン処理のセキュリティを監査する',
      description: null,
      acceptanceCriteria: ['監査結果を docs/audit.md にまとめる'],
    });
    expect(issues.map((i) => i.code)).toContain('no_unchanged_route');
  });

  it('is satisfied once that ending is written', () => {
    const issues = findSpecIssues({
      title: 'ログイン処理のセキュリティを監査する',
      description: null,
      acceptanceCriteria: [
        '監査結果を docs/audit.md にまとめる',
        '問題がなければ「修正不要」と根拠を verify.md に書く',
      ],
    });
    expect(issues.map((i) => i.code)).not.toContain('no_unchanged_route');
  });

  it('does not ask it of a task that builds something', () => {
    const issues = findSpecIssues({
      title: '検索ボックスを追加する',
      description: null,
      acceptanceCriteria: ['GET /tasks?q= が該当タスクを返す'],
    });
    expect(issues).toEqual([]);
  });

  // Trial #1499: 「点検」 in a README-writing task's title asked for the
  // ending although its deliverable was a PR. The deliverable decides.
  it('goes by the deliverable over a keyword in the title', () => {
    const pr = findSpecIssues({
      title: '完了条件の点検の試験: README に書き足す',
      description: null,
      acceptanceCriteria: ['README.md に 3 点を書く'],
      deliverable: 'pr',
    });
    expect(pr).toEqual([]);
    const report = findSpecIssues({
      title: '検索ボックスの使われ方',
      description: null,
      acceptanceCriteria: ['結果を docs/search.md にまとめる'],
      deliverable: 'report',
    });
    expect(report.map((i) => i.code)).toContain('no_unchanged_route');
  });
});

// The diff review of #1590: a fixed phrase that only says "a unit test" must
// not silence the warning. The warning stays, and points at the check written.
describe('a criterion with a check clause added', () => {
  it('is still reported as unreachable, pointing at that clause', () => {
    const issues = findCriterionIssues(
      'CI がすべて緑になる（確かめ方: 該当する関数のユニットテストで示し、作業中に得られない結果は待たない）',
      'jury',
    );
    const unreachable = issues.find((i) => i.code === 'unreachable');
    expect(unreachable?.suggestion).toContain('確かめ方');
  });
});

describe('what the model is told', () => {
  // The same rules, in the prompts that write criteria, so a draft starts
  // out following them rather than being flagged afterwards.
  it('states every rule', () => {
    for (const word of ['CI', 'マージ', '確認方法', 'しない', '変更不要']) {
      expect(CRITERIA_RULES_PROMPT).toContain(word);
    }
  });
});

// Found in the #1545 trial (task #1498): "`node --test a.test.cjs …` がすべて
// 成功する" could not be met, because 12 tests in that file already failed
// on Windows before the change. The verifier honestly wrote 一部失敗.
describe('a criterion that asks a whole existing suite to pass', () => {
  it.each([
    '`node --test rapitas-desktop/scripts/dev-pull.test.cjs` がすべて成功する',
    'bun test services/workflow の全テストが通る',
    '既存のテストが全件パスする',
  ])('flags %s', (text) => {
    expect(codes(text)).toContain('whole_suite');
  });

  // #1590: comparing with "before the change" still asks for the whole suite —
  // a verifier ran about 1,000 files twice to meet it (task #1542).
  it.each([
    '変更前に通っていたテストがすべて通る',
    'すべてのテストが通る',
    '全テストが通る',
    '変更前に通っていたテストが変更後もすべて通る',
  ])('flags %s', (text) => {
    expect(codes(text)).toContain('whole_suite');
  });

  it('leaves a quoted phrase alone', () => {
    expect(
      codes('「全テストが通る」に置き換えが起きることをテストで示す（確認方法: a.test.ts）'),
    ).not.toContain('whole_suite');
  });

  it('accepts a range limited to the changed files', () => {
    expect(codes('変更したファイルのテストがすべて通る')).not.toContain('whole_suite');
  });

  it.each([
    ['suggestion', () => findCriterionIssues('全テストが通る', 'jury')[0]?.suggestion ?? ''],
    ['prompt', () => CRITERIA_RULES_PROMPT],
  ])('the example in the %s raises no issue when used as a criterion', (_name, read) => {
    const examples = [...read().matchAll(/「([^」]+)」/g)].map((m) => m[1]);
    const example = examples.find((e) => e.includes('直接 import'));
    expect(findCriterionIssues(example ?? '', 'jury')).toEqual([]);
  });

  it('leaves the new tests alone', () => {
    expect(codes('新しく足した dev-pull.test.cjs のテストがすべて通る')).not.toContain(
      'whole_suite',
    );
  });

  it('is in what the model is told', () => {
    expect(CRITERIA_RULES_PROMPT).toContain('変更前');
  });
});
