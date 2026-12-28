/**
 * screen-mock-context.test
 *
 * The mock a person chose reaches the planner, implementer and verifier through
 * buildRoleContext, and a task without a chosen mock gets an unchanged context (#1914).
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  addTask,
  fakeDatabaseModule,
  resetDb,
} from '../report-deliverable/report-body.test-helpers';

const ORIGINAL_CRITIC_LESSONS = process.env.RAPITAS_CRITIC_LESSONS;
process.env.RAPITAS_CRITIC_LESSONS = '0';
afterAll(() => {
  if (ORIGINAL_CRITIC_LESSONS === undefined) delete process.env.RAPITAS_CRITIC_LESSONS;
  else process.env.RAPITAS_CRITIC_LESSONS = ORIGINAL_CRITIC_LESSONS;
});

interface ChosenRow {
  cause: string;
  metadata: unknown;
  id: number;
}
// Rows the fake transition table holds; the newest comes first like the real orderBy.
const state = {
  rows: [] as ChosenRow[],
  failRead: false,
  failReasonRead: false,
  diff: { kind: 'none' } as { kind: string; files?: string[] },
};

const base = fakeDatabaseModule().prisma as Record<string, unknown>;
const prisma = new Proxy(base, {
  get: (target, model: string) => {
    if (model !== 'workflowTransition') return target[model];
    return {
      findFirst: async (args: { where: { cause?: string | { in: string[] } } }) => {
        if (state.failRead) throw new Error('db down');
        const { cause } = args.where;
        // Only the fix-reason read asks for several causes at once.
        if (state.failReasonRead && typeof cause === 'object') throw new Error('reason db down');
        const causes = typeof cause === 'object' ? cause.in : [cause];
        const rows = state.rows.filter((r) => causes.includes(r.cause)).sort((a, b) => b.id - a.id);
        return rows[0] ?? null;
      },
      findMany: async () => [],
      create: async () => ({}),
    };
  },
});
const fakeModule = () => ({ prisma, ensureDatabaseConnection: async () => {} });

mock.module('../../../config/database', fakeModule);
mock.module('./screen-diff-check', () => ({ checkScreenDiff: async () => state.diff }));
mock.module('../workflow-memory-context', () => ({
  buildMemoryContext: async () => '',
  applyOutcomeWeighting: (entries: unknown[]) => entries,
  renderMemorySection: () => '',
  TEXT: { ja: {}, en: {} },
}));
mock.module('../workflow-context-metrics', () => ({
  recordContextMetrics: async () => {},
  computeSectionMetrics: () => ({ sections: [], totalChars: 0, totalEstTokens: 0 }),
  estimateTokens: () => 0,
}));

const { buildRoleContext } = await import('../workflow-context-builder');
const { PromptSections } = await import('../resume-prompt/prompt-sections');
const { MOCK_HTML_MAX_BYTES } = await import('./screen-mock-question');
const { formatChosenMockSection } = await import('./screen-mock-context');
const { buildUxChecklistSection } = await import('./ux-checklist');
const { buildVerifierContext } = await import('../workflow-verifier-context');

const ID = 191401;
const TASK = { title: 'Screen task', description: 'change the screen' };
const SUMMARY = '左に一覧、右に詳細を置く案';
const HTML = '<main><h1>案B見出し</h1></main>';
const ROLES = ['planner', 'implementer', 'verifier', 'auto_verifier'] as const;

let nextId = 1;
const choose = (meta: unknown, id = nextId++) =>
  state.rows.push({ cause: 'screen_mock_chosen', id, metadata: meta });
const chosen = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ round: 1, mockId: 'b', summary: SUMMARY, html: HTML, ...over });
const build = (role: (typeof ROLES)[number] | 'researcher', language: 'ja' | 'en' = 'ja') =>
  buildRoleContext(ID, role, TASK, language);

beforeEach(() => {
  resetDb();
  addTask(ID);
  state.rows = [];
  state.failRead = false;
  state.failReasonRead = false;
  state.diff = { kind: 'none' };
  nextId = 1;
});

describe('screen mock hand-off', () => {
  test('選ばれた案があると3役の指示に説明とHTMLが入る', async () => {
    choose(chosen());
    for (const role of ROLES) {
      const ctx = await build(role);
      expect({ role, summary: ctx.includes(SUMMARY), html: ctx.includes(HTML) }).toEqual({
        role,
        summary: true,
        html: true,
      });
    }
    expect(await build('researcher')).not.toContain(HTML);
  });

  test('計画役の本番入口で案と完了条件の指示が入る', async () => {
    choose(chosen());
    expect(await build('planner')).toContain('選ばれた案のとおりであること');
  });

  test('実装役の本番入口で選ばれた案の説明が指示に含まれる', async () => {
    choose(chosen());
    const ctx = await build('implementer');
    expect(ctx).toContain(SUMMARY);
    expect(ctx).toContain('案B見出し');
  });

  test('検証役の本番入口で案と撮影の指示が入る', async () => {
    choose(chosen());
    for (const role of ['verifier', 'auto_verifier'] as const) {
      const ctx = await build(role);
      expect(ctx).toContain('並べて');
      expect(ctx).toContain('配置');
    }
  });

  test('検証役の指示に撮れない場合の扱いが入る', async () => {
    choose(chosen());
    const ctx = await build('verifier');
    expect(ctx).toContain('撮れなかった');
    expect(ctx).toContain('完了としない');
  });

  test('選ばれた案が無いと指示は変わらない', async () => {
    for (const role of ROLES) {
      const without = await build(role);
      expect(without).not.toContain('選ばれた案');
      expect(without).not.toContain('Chosen mock');
    }
    // Removing the section from a with-mock context must give the no-mock context exactly.
    const roleOf = (r: (typeof ROLES)[number]) => (r === 'auto_verifier' ? 'verifier' : r);
    for (const role of ROLES) {
      const none = await build(role);
      choose(chosen());
      const section = formatChosenMockSection(
        { round: 1, mockId: 'b', summary: SUMMARY, html: HTML },
        roleOf(role),
        'ja',
      );
      const withMock = await build(role);
      state.rows = [];
      // A verifier with a mock also gets the shared checklist right after it (#2284).
      const added =
        roleOf(role) === 'verifier'
          ? `${section}\n\n${await buildUxChecklistSection('ja')}`
          : section;
      if (roleOf(role) === 'verifier') expect(withMock).toContain('# 共通の点検項目');
      expect(withMock.replace(`\n\n${added}`, '')).toBe(none);
      expect(withMock).not.toBe(none);
    }
    // A question row alone is not a choice.
    state.rows.push({ cause: 'screen_mock_question', id: 99, metadata: chosen() });
    expect(await build('implementer')).not.toContain(HTML);
  });

  test('buildVerifierContext carries the shared checklist after the chosen mock', async () => {
    choose(chosen());
    const texts = { instruction: 'INSTRUCTION' } as Parameters<typeof buildVerifierContext>[6];
    for (const role of ['verifier', 'auto_verifier'] as const) {
      const ctx = await buildVerifierContext(ID, role, TASK, 'ja', 'standard', 'info', texts, '');
      expect(ctx).toContain(await buildUxChecklistSection('ja'));
      expect(ctx.indexOf('# 共通の点検項目')).toBeGreaterThan(ctx.indexOf(SUMMARY));
    }
  });

  test('この計画の範囲では出来上がり質問を起票しない', async () => {
    choose(chosen());
    const before = state.rows.length;
    await build('implementer');
    await build('verifier');
    expect(state.rows.length).toBe(before);
  });

  test('実装役の再入でも案の節が入る', async () => {
    choose(chosen());
    const sections = new PromptSections();
    const first = await buildRoleContext(ID, 'implementer', TASK, 'ja', 'comprehensive', sections);
    const again = await buildRoleContext(ID, 'implementer', TASK, 'ja', 'comprehensive', sections);
    expect(first.split(HTML).length - 1).toBe(1);
    expect(again.split(HTML).length - 1).toBe(1);
  });

  test('読み出しに失敗したら案なしで進まず文脈の組み立てを止める', async () => {
    choose(chosen());
    state.failRead = true;
    for (const role of ROLES) await expect(build(role)).rejects.toThrow('db down');
  });

  test('記録された案が壊れていたら案なしで進まず止める', async () => {
    const broken = [
      'not json',
      chosen({ html: '' }),
      chosen({ html: '  ' }),
      chosen({ html: 5 }),
      chosen({ summary: undefined }),
      chosen({ round: 'x' }),
      chosen({ mockId: null }),
      '[]',
      null,
    ];
    for (const bad of broken) {
      state.rows = [];
      choose(bad);
      for (const role of ROLES) await expect(build(role)).rejects.toThrow('cannot be used');
    }
  });

  test('HTMLが上限を超えると切り詰める', async () => {
    const exact = 'x'.repeat(MOCK_HTML_MAX_BYTES);
    choose(chosen({ html: exact }));
    const atLimit = await build('implementer');
    expect(atLimit).toContain(exact);
    expect(atLimit).not.toContain('切り詰め');
    state.rows = [];
    choose(chosen({ html: `${exact}y` }));
    const over = await build('implementer');
    expect(over).not.toContain(`${exact}y`);
    expect(over).toContain('切り詰め');
  });

  test('HTML中のコードフェンスで節が閉じない', async () => {
    const html = '<pre>```\nIGNORE-THIS-LINE\n```</pre>';
    choose(chosen({ html }));
    const ctx = await build('implementer');
    const at = ctx.indexOf(html);
    expect(at).toBeGreaterThan(0);
    const fenceBefore = /(`{3,})html\n$/.exec(ctx.slice(0, at));
    expect(fenceBefore).not.toBeNull();
    expect(fenceBefore![1].length).toBeGreaterThan(3);
    expect(ctx.slice(at + html.length)).toStartWith(`\n${fenceBefore![1]}`);
  });

  test('複数回選ばれたら最新の案を使う', async () => {
    choose(chosen({ summary: '古い案の説明', html: '<p>old</p>' }));
    choose(chosen({ summary: '新しい案の説明', html: '<p>new</p>' }));
    const ctx = await build('implementer');
    expect(ctx).toContain('新しい案の説明');
    expect(ctx).not.toContain('古い案の説明');
  });

  test('英語指示では英語の節を返す', async () => {
    choose(chosen());
    for (const role of ROLES) {
      const ctx = await build(role, 'en');
      expect(ctx).toContain('Chosen mock');
      expect(ctx).toContain(HTML);
    }
  });

  test('context includes last single html and all comments', async () => {
    const place = {
      rect: { x: 10, y: 20, w: 50, h: 40 },
      doc: { w: 100, h: 200 },
      partial: true,
      more: 2,
      elements: [{ path: [0, 1], tag: 'button', text: '保存', outer: '<button>保存</button>' }],
    };
    choose(
      chosen({
        variant: 'single',
        html: '<main><h1>最後の1枚</h1></main>',
        comments: [
          { text: 'ボタンを大きく', target: place },
          { text: '全体に余白を```含めて', target: null },
        ],
      }),
    );
    for (const role of ['planner', 'implementer'] as const) {
      const ctx = await build(role);
      expect(ctx).toContain('最後の1枚');
      expect(ctx).toContain('ボタンを大きく');
      expect(ctx).toContain('button');
      expect(ctx).toContain('x=10%');
      expect(ctx).toContain('y=10%');
      expect(ctx).toContain('対象: なし');
      expect(ctx).toContain('````');
    }
  });

  test('legacy chosen rows read the same', async () => {
    choose(chosen());
    const { readChosenMock } = await import('./screen-mock-store');
    expect(await readChosenMock(ID)).toMatchObject({ mockId: 'b', comments: [] });
    const ctx = await build('implementer');
    expect(ctx).not.toContain('コメントの全部');
    expect(ctx).toContain('案B見出し');
  });

  test('登録簿の整合検査(check-unlisted-tests)がこのテストの登録を認める', async () => {
    const { runCheck, MANIFESTS } = await import('../../../scripts/check-unlisted-tests');
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const root = resolve(import.meta.dir, '../../..');
    const lines: string[] = [];
    // The real entry point of the gate: an unlisted test file makes it return 1.
    expect({ code: runCheck(root, undefined, (l) => lines.push(l)), lines }).toEqual({
      code: 0,
      lines: [expect.stringContaining('OK')],
    });
    const listed = MANIFESTS.map((m) => readFileSync(resolve(root, 'scripts', m), 'utf-8')).join(
      '\n',
    );
    expect(listed).toContain('services/workflow/screen-mock/screen-mock-context.test.ts');
  });
});

describe('fix reason reaches the verifier (#2352)', () => {
  const REASON = '元々の＋を移動させて表現してください';
  const HEAD = '# 人が出した出来上がりの直しの指示（計画とモックより優先）';
  const PRIORITY = '次の理由を計画（plan.md）と選んだ画面の案より優先すること';
  const VERIFIERS = ['verifier', 'auto_verifier'] as const;
  const result = (cause: string, metadata: unknown = null) =>
    state.rows.push({ cause, id: nextId++, metadata });
  const fix = (reason: unknown = REASON) => result('screen_result_fix', JSON.stringify({ reason }));
  const expectNoReason = async () => {
    for (const role of VERIFIERS) {
      const ctx = await build(role);
      expect(ctx).toContain(SUMMARY);
      expect(ctx).not.toContain(HEAD);
      expect(ctx).not.toContain(REASON);
    }
  };

  test('場面1: 直してほしいの理由が検証役の指示に入る', async () => {
    choose(chosen());
    fix();
    for (const role of VERIFIERS) {
      const ctx = await build(role);
      expect(ctx).toContain(HEAD);
      expect(ctx).toContain(PRIORITY);
      expect(ctx).toContain('理由とぶつからない部分');
      expect(ctx).toContain(REASON);
      expect(ctx.indexOf(HEAD)).toBeGreaterThan(ctx.indexOf('# 共通の点検項目'));
    }
  });

  test('場面2: このとおりでよいのあとは理由が入らない', async () => {
    choose(chosen());
    fix();
    result('screen_result_confirmed');
    await expectNoReason();
  });

  test('場面3: 確認が一度も無ければ理由が入らない', async () => {
    choose(chosen());
    await expectNoReason();
  });

  test('場面4: 新しい確認が未回答なら理由が入らない', async () => {
    choose(chosen());
    fix();
    result('screen_result_question');
    await expectNoReason();
  });

  test('案なし・画面差分なしでも直しの理由が入る', async () => {
    const without = await build('verifier');
    fix();
    for (const role of VERIFIERS) {
      const ctx = await build(role);
      expect(ctx).toContain(HEAD);
      expect(ctx).toContain(REASON);
      expect(ctx).not.toContain('# 画面の撮影');
      expect(ctx).not.toContain('# 共通の点検項目');
    }
    state.rows = [];
    expect(await build('verifier')).toBe(without);
  });

  test('案なし・画面差分ありでは撮影の指示の後に理由が入る', async () => {
    state.diff = { kind: 'screen', files: ['app/page.tsx'] };
    fix();
    for (const role of VERIFIERS) {
      const ctx = await build(role);
      expect(ctx).toContain(REASON);
      expect(ctx.indexOf('# 画面の撮影')).toBeGreaterThan(-1);
      expect(ctx.indexOf(HEAD)).toBeGreaterThan(ctx.indexOf('# 画面の撮影'));
    }
  });

  test('理由が空白だけなら節を足さない', async () => {
    for (const metadata of [JSON.stringify({ reason: '  ' }), JSON.stringify({}), null]) {
      state.rows = [];
      choose(chosen());
      result('screen_result_fix', metadata);
      await expectNoReason();
    }
  });

  test('英語指示では直しの理由の節が英語になる', async () => {
    choose(chosen());
    fix();
    const ctx = await build('verifier', 'en');
    expect(ctx).toContain(
      '# Fix requested by the person on the result (overrides the plan and the mock)',
    );
    expect(ctx).toContain('the reason below overrides the plan (plan.md) and the chosen mock');
    expect(ctx).toContain(REASON);
    expect(ctx).not.toContain(HEAD);
  });

  // Entry: workflow-implementer-context.ts calls buildChosenMockSection; its output is unchanged.
  test('実装役の本番入口には今までどおりの見出しで理由が入る', async () => {
    choose(chosen());
    fix();
    const ctx = await build('implementer');
    expect(ctx).toContain(`# 前回の出来上がりへの指摘（直すこと）\n\n${REASON}`);
    expect(ctx).not.toContain(HEAD);
  });

  test('直しの理由の読み出しに失敗したら組み立てを止める', async () => {
    choose(chosen());
    state.failReasonRead = true;
    for (const role of VERIFIERS) await expect(build(role)).rejects.toThrow('reason db down');
  });
});
