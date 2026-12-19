/**
 * research-criteria-review.test
 *
 * The researcher's criteria review settles the criteria before the plan
 * (#1561): a person's task stops at awaiting_question and resumes at
 * research_done without running research again; the system's own task adopts
 * the rewrite; an ok, a missing block or a resumed task goes on.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
let row: Row | null = null;
const taskUpdate = mock(async (_a: unknown) => ({}));
const prismaStub = { task: { findUnique: async () => row, update: taskUpdate } };
mock.module('../../config', () => ({ prisma: prismaStub }));
// Without this the mode settings open the real client and each call waits for it.
mock.module('../../config/database', () => ({ prisma: prismaStub }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const written: Array<{ type: string; body: string }> = [];
mock.module('./workflow-file-utils', () => ({
  writeWorkflowFile: async (_id: number, type: string, body: string) => {
    written.push({ type, body });
  },
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('./transition-recorder', () => ({ recordTransition }));
mock.module('../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
const writeTaskCriteria = mock(async (_db: unknown, _input: Record<string, unknown>) => ({
  ok: true,
  revision: 'rev-after',
}));
mock.module('../task/task-criteria-write', () => ({ writeTaskCriteria }));

const { settleCriteriaFromResearch, RESEARCH_CRITERIA_CAUSES } =
  await import('./research-criteria-review');
const { reviewQuestion } = await import('./research-criteria-question');
const { computeCriteriaRevision } = await import('../task/task-criteria-revision');
const { scopeTestCriteria } = await import('../intake/criteria-autofix');
const { parseQuestionOptionsBlock } = await import('./question-options-parser');

const task = (over: Row = {}): Row => ({
  id: 7,
  title: 'ログに理由を残す',
  workflowStatus: 'research_done',
  acceptanceCriteria: '["dev-pull.test.cjs のテストが通る"]',
  autoCreatedFromBacklog: false,
  agentGenerated: false,
  theme: { isDevelopment: true },
  ...over,
});

const research = (block: object | null) =>
  ['# 調査', '## 完了条件の点検', '...'].join('\n') +
  (block ? `\n\`\`\`json criteria-review\n${JSON.stringify(block)}\n\`\`\`\n` : '');

const REVISE = {
  verdict: 'revise',
  findings: [{ index: 0, kind: 'unverifiable', problem: '12件が変更前から落ちる' }],
  proposed: ['変更前に通っていたテストが変更後も通る'],
};
const ADDITIVE = {
  ...REVISE,
  proposed: ['dev-pull.test.cjs のテストが通る', '失敗の理由がログに残る'],
};
const causes = () => recordTransition.mock.calls.map((c) => c[0].cause);

beforeEach(() => {
  row = task();
  written.length = 0;
  taskUpdate.mockClear();
  recordTransition.mockClear();
  writeTaskCriteria.mockClear();
});

describe('a person’s task', () => {
  it('stops before the plan, asking with the findings and the rewrite', async () => {
    expect(await settleCriteriaFromResearch(7, research(REVISE))).toBe(true);
    expect(written[0].type).toBe('question');
    expect(written[0].body).toContain('12件が変更前から落ちる');
    expect(written[0].body).toContain('変更前に通っていたテストが変更後も通る');
    expect(taskUpdate.mock.calls[0][0]).toMatchObject({
      data: { workflowStatus: 'awaiting_question' },
    });
    expect(writeTaskCriteria).not.toHaveBeenCalled();
  });

  // The answer must return to research_done: a spec_change answer resets to
  // draft and would run the research again.
  it('resumes at research_done once answered, not at draft', async () => {
    await settleCriteriaFromResearch(7, research(REVISE));
    const q = recordTransition.mock.calls.find(
      (c) => c[0].cause === RESEARCH_CRITERIA_CAUSES.question,
    )?.[0];
    expect(q).toMatchObject({ toStatus: 'awaiting_question' });
    expect(q?.metadata).toMatchObject({
      previousStatus: 'research_done',
      kind: 'execution_continuation',
    });
  });
});

describe('a task the system filed', () => {
  it('adopts the rewrite and goes on', async () => {
    row = task({ autoCreatedFromBacklog: true });
    expect(await settleCriteriaFromResearch(7, research(REVISE))).toBe(false);
    expect(writeTaskCriteria.mock.calls[0][1].next).toEqual({
      acceptanceCriteria: REVISE.proposed,
    });
    expect(causes()).toContain(RESEARCH_CRITERIA_CAUSES.adopted);
    expect(written).toEqual([]);
  });
});

describe('going on', () => {
  it('records an ok and goes on', async () => {
    expect(
      await settleCriteriaFromResearch(7, research({ verdict: 'ok', findings: [], proposed: [] })),
    ).toBe(false);
    expect(causes()).toEqual([RESEARCH_CRITERIA_CAUSES.reviewed, 'task_fit_judged']);
  });

  it('goes on when research.md carries no review', async () => {
    expect(await settleCriteriaFromResearch(7, research(null))).toBe(false);
    expect(causes()).toEqual(['task_fit_judged']);
  });

  // Already asked (HTTP save) or resumed: the CLI epilogue must not ask again.
  it('does nothing unless the task has just settled at research_done', async () => {
    row = task({ workflowStatus: 'awaiting_question' });
    expect(await settleCriteriaFromResearch(7, research(REVISE))).toBe(false);
    expect(written).toEqual([]);
  });
});

// Task 1509 (2026-11-20): the only criterion was 「使いやすくなっていること」.
// The question offered the researcher's own guesses (sort by due date, keep
// the sort across reloads) as "the rewrite — answer if fine", and never asked
// what the person found hard to use. Accepting it would build features nobody
// asked for.
describe('when no criterion survives the review', () => {
  const VAGUE = {
    verdict: 'revise',
    findings: [
      { index: 0, kind: 'unverifiable', problem: '主観的で判定できない' },
      { index: 0, kind: 'insufficient', problem: '対象画面と改善の方向が書かれていない' },
    ],
    proposed: ['並べ替えに期限順が加わる'],
  };
  const vagueResearch = () =>
    research(VAGUE).replace(
      '## 完了条件の点検',
      '## 未確定事項（プランナーが解決すべき項目）\n- [ ] 何が使いにくいのか\n- [ ] 対象画面はどこか\n\n## 完了条件の点検',
    );

  it('asks what the person wants first, from the open items research left', async () => {
    row = task({ acceptanceCriteria: '["使いやすくなっていること"]' });
    await settleCriteriaFromResearch(7, vagueResearch());
    const body = written[0].body;
    expect(body).toContain('何が使いにくいのか');
    expect(body).toContain('対象画面はどこか');
    expect(body.indexOf('何が使いにくいのか')).toBeLessThan(
      body.indexOf('並べ替えに期限順が加わる'),
    );
  });

  it('labels the rewrite as the researcher’s guess, not a default to accept', async () => {
    row = task({ acceptanceCriteria: '["使いやすくなっていること"]' });
    await settleCriteriaFromResearch(7, vagueResearch());
    const body = written[0].body;
    expect(body).toContain('推測');
    // Keeping the current criteria cannot work: none of them can be checked.
    expect(body).not.toContain('いまの条件のままでよければ');
  });

  it('a partly fixable review keeps the plain rewrite question', async () => {
    await settleCriteriaFromResearch(7, research(REVISE));
    expect(written[0].body).toContain('いまの条件のままでよければ');
  });
});

// Task 1510 (2026-11-20): 未確定事項 holds the researcher's own to-dos as
// well as questions for the requester. Listed under 教えてほしいこと, the
// person was asked to 「全数確認する」 and 「詳細に確認する」 — work, not a question.
describe('what it asks the person', () => {
  const MIXED = {
    verdict: 'revise',
    findings: [{ index: 0, kind: 'ambiguous', problem: '分かりやすさの基準が無い' }],
    proposed: ['全通知タイプがフォールバックに落ちない'],
  };
  const mixedResearch = () =>
    research(MIXED).replace(
      '## 完了条件の点検',
      [
        '## 未確定事項（プランナーが解決すべき項目）',
        '- 「分かりにくい」の中身はどれか。アイコン、文言、一覧のどれを指すか。',
        '- バックエンドの全 `createNotification` 呼び出しを全数確認する。',
        '- `useNotifications.ts` の挙動を詳細に確認する。今回は未読。',
        '- 重要通知をトースト化するか？',
        '',
        '## 完了条件の点検',
      ].join('\n'),
    );

  it('lists only the items that ask something, not the researcher’s to-dos', async () => {
    row = task({ acceptanceCriteria: '["通知が分かりやすくなっていること"]' });
    await settleCriteriaFromResearch(7, mixedResearch());
    const body = written[0].body;
    expect(body).toContain('「分かりにくい」の中身はどれか');
    expect(body).toContain('重要通知をトースト化するか？');
    expect(body).not.toContain('全数確認する');
    expect(body).not.toContain('詳細に確認する');
  });
});

// Asked 2026-11-20: the criteria question showed only a free-text box. When
// the researcher has a rewrite, the person should be able to adopt it with
// one button; the box is for when only they can answer.
describe('the choices it offers', () => {
  const block = (body: string) => {
    const m = body.match(/```json:options\s*\n([\s\S]*?)```/);
    if (!m) throw new Error('no json:options block');
    return JSON.parse(m[1]) as {
      questions: {
        id: string;
        options: { key: string; label: string }[];
        recommended: string;
        recommendedReason: string;
        freeTextRequired: boolean;
        freeTextReason: string | null;
      }[];
    };
  };

  it('recommends adopting the rewrite, without a free-text box', async () => {
    await settleCriteriaFromResearch(7, research(ADDITIVE));
    const q = block(written[0].body).questions[0];
    expect(q.options.map((o) => o.key)).toEqual(['adopt', 'keep']);
    expect(q.recommended).toBe('adopt');
    expect(q.recommendedReason).not.toBe('');
    expect(q.freeTextRequired).toBe(false);
  });

  it('asks for the purpose in the box when no criterion says what is wanted', async () => {
    row = task({ acceptanceCriteria: '["使いやすくなっていること"]' });
    await settleCriteriaFromResearch(
      7,
      research({
        verdict: 'revise',
        findings: [{ index: 0, kind: 'ambiguous', problem: '基準が無い' }],
        proposed: ['期限順で並ぶ'],
      }),
    );
    const q = block(written[0].body).questions[0];
    expect(q.freeTextRequired).toBe(true);
    expect(q.freeTextReason).not.toBe('');
    // Only the form: a guess at the goal is not a one-click answer.
    expect(q.options).toEqual([]);
    expect(q.recommended).toBe('');
  });

  it('keeps the rewrite on the question so the answer can apply it', async () => {
    await settleCriteriaFromResearch(7, research(REVISE));
    const q = recordTransition.mock.calls.find(
      (c) => c[0].cause === RESEARCH_CRITERIA_CAUSES.question,
    )?.[0];
    expect(q?.metadata).toMatchObject({ proposedCriteria: REVISE.proposed });
  });
});

// Task 2058: a rewrite that keeps every criterion word for word and only adds
// to them cannot narrow the request, so it may be adopted without a person.
describe('a rewrite that only adds criteria', () => {
  const ORIGINAL = ['一覧が表示される', 'Abc を検索できる', '0件の表示が出る'];
  const ADDED = ['1件のときも表示される', '再読込の後も表示が残る'];
  const insufficient = (criteria: string[]) =>
    criteria.map((_, index) => ({ index, kind: 'insufficient', problem: '目的に届かない' }));
  const partial = [{ index: 0, kind: 'unverifiable', problem: '確かめられない' }];

  /** The criteria question the production entry writes for this rewrite. */
  async function asked(criteria: string[], proposed: string[], findings: object[]) {
    row = task({ acceptanceCriteria: JSON.stringify(criteria) });
    written.length = 0;
    await settleCriteriaFromResearch(7, research({ verdict: 'revise', findings, proposed }));
    return parseQuestionOptionsBlock(written[0].body)!.questions[0];
  }

  it('recommends adopt even when no criterion says what is wanted', async () => {
    const q = await asked(ORIGINAL, [...ORIGINAL, ...ADDED], insufficient(ORIGINAL));
    expect(q).toMatchObject({ recommended: 'adopt', freeTextRequired: false });
    expect(q.options.map((o) => o.key)).toEqual(['adopt', 'keep']);
    expect(q.recommendedReason).toContain('一字も変えず');
  });

  it.each([
    ['言い換え', 'Abc を名前で検索できる'],
    ['全角', 'Ａｂｃ を検索できる'],
    ['大小', 'abc を検索できる'],
  ])('言い換えの案は目的不明でもそうでなくても推奨しない（%s）', async (_name, changed) => {
    const proposed = [ORIGINAL[0], changed, ORIGINAL[2], ...ADDED];
    const unclear = await asked(ORIGINAL, proposed, insufficient(ORIGINAL));
    expect(unclear).toMatchObject({ recommended: '', freeTextRequired: true, options: [] });
    const clear = await asked(ORIGINAL, proposed, partial);
    expect(clear).toMatchObject({ recommended: '', freeTextRequired: false });
    expect(clear.options.map((o) => o.key)).toEqual(['adopt', 'keep']);
  });

  it('書き直しが0件なら推奨しない', () => {
    const body = reviewQuestion('一覧', ORIGINAL, {
      verdict: 'revise',
      findings: [{ index: 0, kind: 'unverifiable', problem: '確かめられない' }],
      proposed: [],
    });
    expect(parseQuestionOptionsBlock(body)!.questions[0].recommended).toBe('');
  });

  it('削除・追加なしは推奨せず、前後の空白は無視する', async () => {
    for (const proposed of [
      [ORIGINAL[0], ORIGINAL[1], ...ADDED], // one removed
      ORIGINAL, // nothing added
      [...ORIGINAL, ORIGINAL[0]], // a repeat adds nothing
      [...ORIGINAL, '   '], // a blank adds nothing
    ]) {
      expect((await asked(ORIGINAL, proposed, partial)).recommended).toBe('');
    }
    const spaced = [...ORIGINAL.map((c) => `  ${c}\n`), ADDED[0]];
    expect((await asked(ORIGINAL, spaced, partial)).recommended).toBe('adopt');
    const twice = ['同じ条件', '同じ条件'];
    expect((await asked(twice, ['同じ条件', ADDED[0]], partial)).recommended).toBe('');
  });

  it('全件テストを求める元の条件があれば推奨しない', async () => {
    const whole = 'バックエンドの全テストが通る';
    expect(scopeTestCriteria([whole])[0]).not.toBe(whole);
    const q = await asked([whole], [whole, ADDED[0]], partial);
    expect(q.recommended).toBe('');
  });

  it('質問の遷移に criteriaRevision を残す', async () => {
    const stored = {
      goals: '["探せるようにする"]',
      constraints: '["TDD"]',
      acceptanceCriteria: JSON.stringify(ORIGINAL),
    };
    row = task(stored);
    await settleCriteriaFromResearch(
      7,
      research({ verdict: 'revise', findings: partial, proposed: [...ORIGINAL, ...ADDED] }),
    );
    const q = recordTransition.mock.calls.find(
      (c) => c[0].cause === RESEARCH_CRITERIA_CAUSES.question,
    )?.[0];
    expect(q?.metadata).toMatchObject({ criteriaRevision: computeCriteriaRevision(stored) });
  });
});
