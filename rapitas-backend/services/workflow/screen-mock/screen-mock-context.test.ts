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
const state = { rows: [] as ChosenRow[], failRead: false };

const base = fakeDatabaseModule().prisma as Record<string, unknown>;
const prisma = new Proxy(base, {
  get: (target, model: string) => {
    if (model !== 'workflowTransition') return target[model];
    return {
      findFirst: async (args: { where: { cause?: string } }) => {
        if (state.failRead) throw new Error('db down');
        const rows = state.rows
          .filter((r) => r.cause === args.where.cause)
          .sort((a, b) => b.id - a.id);
        return rows[0] ?? null;
      },
      findMany: async () => [],
      create: async () => ({}),
    };
  },
});
const warnings: unknown[][] = [];
const noop = () => {};
const logger = new Proxy({} as Record<string, unknown>, {
  get: (_t, name: string) => (name === 'warn' ? (...a: unknown[]) => warnings.push(a) : noop),
});
mock.module('../../../config/logger', () => ({ createLogger: () => logger }));
const fakeModule = () => ({ prisma, ensureDatabaseConnection: async () => {} });

mock.module('../../../config/database', fakeModule);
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
  warnings.length = 0;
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
      expect(withMock.replace(`\n\n${section}`, '')).toBe(none);
      expect(withMock).not.toBe(none);
    }
    // A question row alone is not a choice.
    state.rows.push({ cause: 'screen_mock_question', id: 99, metadata: chosen() });
    expect(await build('implementer')).not.toContain(HTML);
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

  test('読み出しに失敗しても文脈の組み立ては止まらない', async () => {
    choose(chosen());
    state.failRead = true;
    for (const role of ROLES) {
      const ctx = await build(role);
      expect(ctx.length).toBeGreaterThan(0);
      expect(ctx).not.toContain(HTML);
    }
    const ours = warnings.filter((w) => String(w[1]).includes('chosen mock'));
    expect(ours.length).toBe(ROLES.length);
  });

  test('壊れた案は案なしとして扱う', async () => {
    for (const bad of ['not json', chosen({ html: '' }), chosen({ html: '  ' }), '[]', null]) {
      state.rows = [];
      choose(bad);
      const ctx = await build('implementer');
      expect(ctx).not.toContain('選ばれた案');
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
