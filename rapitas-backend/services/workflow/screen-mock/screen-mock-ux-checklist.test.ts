/**
 * screen-mock-ux-checklist.test
 *
 * The shared UX checklist reaches the mocks and the verifier (#2284), checked
 * through the entries that call the model and build the context. A re-draw is
 * driven by the answer route (screen-mock-single-answer), and every mock is checked
 * for the whole checklist body, not only its heading.
 *
 * NOTE: ux-checklist is imported only inside tests, so the scenes also run
 * against the code before the change and fail on their assertions there.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Row = Record<string, unknown>;
const REPO = join(import.meta.dir, '../../../..');
const CHECKLIST = join(REPO, 'docs/design/ux-checklist.md');
const HEADING = '## 共通の点検項目';
const BODY = readFileSync(CHECKLIST, 'utf-8');

let row: Row = {};
let chosenRow: Row | null = null;
let screenKind: 'none' | 'screen' | 'unreadable' = 'screen';
const transitions: { cause: string; metadata: string }[] = [];
const warns: string[] = [];
const logger = () => ({
  info: () => {},
  error: () => {},
  debug: () => {},
  warn: (...args: unknown[]) => void warns.push(String(args[args.length - 1])),
});
mock.module('../../../config', () => ({
  createLogger: logger,
  prisma: {
    task: {
      // Only this task exists, so a caller passing another id cannot read its rules.
      findUnique: async (a: { where: { id: number } }) => (a.where.id === row.id ? row : null),
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    workflowTransition: {
      findFirst: async (a: { where: { cause?: unknown } }) => {
        if (a.where.cause === 'screen_mock_chosen') return chosenRow;
        if (a.where.cause) return null;
        return transitions[transitions.length - 1] ?? null;
      },
      create: async (a: { data: { cause: string; metadata: string } }) => {
        transitions.push(a.data);
        return {};
      },
    },
  },
}));
mock.module('../../../config/logger', () => ({ createLogger: logger }));
// Spread the real module: the answer route imports more of it than the two calls replaced here.
const fileUtils = await import('../workflow-file-utils');
mock.module('../workflow-file-utils', () => ({
  ...fileUtils,
  writeWorkflowFile: async () => {},
  readWorkflowFile: async () => null,
}));
const recorder = await import('../transition-recorder');
mock.module('../transition-recorder', () => ({
  ...recorder,
  recordTransition: async () => undefined,
}));
const notifications = await import('../../communication/notification-service');
mock.module('../../communication/notification-service', () => ({
  ...notifications,
  notifyIntakeQuestionPending: async () => undefined,
}));
const criteriaWrite = await import('../../task/task-criteria-write');
mock.module('../../task/task-criteria-write', () => ({
  ...criteriaWrite,
  writeTaskCriteria: async () => ({ ok: true }),
}));
mock.module('../workflow-mode-config', () => ({
  getModeSettings: async () => ({ mode: 'standard', includePlan: true }),
}));
mock.module('../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
mock.module('./screen-diff-check', () => ({
  checkScreenDiff: async () => ({ kind: screenKind, files: [] }),
}));
const sendAIMessage = mock(async (_o: unknown) => ({
  content: `\`\`\`json screen-mock\n${JSON.stringify({ summary: '案', html: '<!doctype html><html><body><p>a</p></body></html>' })}\n\`\`\``,
}));
// NOTE: The usage-context call (#2285) is answered apart so it shifts no call number below;
// screen-mock-usage-context.test.ts covers it.
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: (o: { messages: { content: string }[] }) =>
    o.messages[0].content.includes('```json usage-context')
      ? Promise.resolve({ content: '' })
      : sendAIMessage(o),
}));

const { settleCriteriaFromResearch } = await import('../research-criteria-review');
const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
const { buildChosenMockSection } = await import('./screen-mock-context');

const { startSingleFromThree } = await import('./screen-mock-single-answer');

const projects: string[] = [];
const project = (visual?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'ux-project-'));
  projects.push(dir);
  if (visual) {
    mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'design', 'visual.md'), visual);
  }
  return dir;
};
const research =
  '調査\n```json task-fit\n{"plannedFiles":["rapitas-frontend/src/a.tsx"],"kinds":["screen"],"changesScreen":true}\n```';
const prompts = () =>
  sendAIMessage.mock.calls.map(
    (c) => (c[0] as { messages: { content: string }[] }).messages[0].content,
  );
const threeMocks = async () => {
  expect(await settleCriteriaFromResearch(2284, research)).toBe(true);
  expect(prompts()).toHaveLength(3);
  return prompts();
};

let restorePath: (() => void) | null = null;
const useChecklist = async (path: string) => {
  const { UX_CHECKLIST_SOURCE } = await import('./ux-checklist');
  const original = UX_CHECKLIST_SOURCE.path;
  UX_CHECKLIST_SOURCE.path = path;
  restorePath = () => void (UX_CHECKLIST_SOURCE.path = original);
};

beforeEach(() => {
  row = {
    id: 2284,
    title: '画面を変える',
    description: '説明',
    workflowStatus: 'research_done',
    acceptanceCriteria: ['条件1'],
    theme: { isDevelopment: true },
  };
  chosenRow = null;
  screenKind = 'screen';
  transitions.length = 0;
  warns.length = 0;
  sendAIMessage.mockClear();
});
afterEach(() => {
  restorePath?.();
  restorePath = null;
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('UX checklist in the mocks', () => {
  it('scene 1: rapitas gets the checklist and the whole design doc', async () => {
    row.workingDirectory = REPO;
    const doc = readFileSync(join(REPO, 'docs/design/ui-design-language.md'), 'utf-8');
    for (const prompt of await threeMocks()) {
      expect(prompt).toContain(HEADING);
      expect(prompt).toContain(BODY);
      expect(prompt).toContain('## 9.');
      expect(prompt).toContain(doc);
    }
  });

  it('scene 2: a project with visual.md gets both', async () => {
    row.workingDirectory = project('PROJECT-VISUAL-RULE');
    for (const prompt of await threeMocks()) {
      expect(prompt).toContain(HEADING);
      expect(prompt).toContain(BODY);
      expect(prompt).toContain('PROJECT-VISUAL-RULE');
      expect(prompt).not.toContain('AI-generated look');
    }
  });

  it('scene 3: a project without visual.md gets the checklist only', async () => {
    row.workingDirectory = project();
    for (const prompt of await threeMocks()) {
      expect(prompt).toContain(HEADING);
      expect(prompt).toContain(BODY);
      expect(prompt).not.toContain('## デザインの決まり');
    }
  });

  it('scene 4: an unreadable checklist keeps the design doc and logs', async () => {
    await useChecklist(join(project(), 'missing.md'));
    row.workingDirectory = project('PROJECT-VISUAL-RULE');
    for (const prompt of await threeMocks()) {
      expect(prompt).not.toContain(HEADING);
      expect(prompt).toContain('PROJECT-VISUAL-RULE');
    }
    expect(warns.some((w) => w.includes('[ux-checklist]'))).toBe(true);
  });
});

const PROJECTS = [
  { name: 'rapitas', dir: () => REPO, rule: 'AI-generated look' },
  { name: 'a project with visual.md', dir: () => project('PROJECT-RULE'), rule: 'PROJECT-RULE' },
  { name: 'a project without visual.md', dir: () => project(), rule: null },
];

const single = { variant: 'single', baseRound: 1, sourceKey: 'mock-1', comments: [] };
const oneMock = [{ id: 'mock-1', summary: '案', html: '<p>a</p>' }];
const comment = { text: '余白を広げる', target: null };
/** The three answers that start a re-draw: from three mocks, again, and after a failure. */
const REDRAWS = [
  { key: 'mock-1', meta: { state: 'ready', mocks: oneMock }, comments: [comment] },
  {
    key: 'send-comments',
    meta: { ...single, state: 'ready', mocks: oneMock },
    comments: [comment],
  },
  {
    key: 'regenerate',
    meta: {
      ...single,
      state: 'failed',
      mocks: [],
      retry: { baseHtml: '<p>a</p>', comments: [comment] },
    },
    comments: undefined,
  },
];

describe('UX checklist in a single re-draw', () => {
  it('a single re-draw carries the checklist', async () => {
    row.workingDirectory = project();
    transitions.push({
      cause: 'screen_mock_question',
      metadata: JSON.stringify({ round: 1, state: 'ready', mocks: [] }),
    });
    const meta = { round: 1, state: 'ready' as const, questionId: 'screen-mock-r1' };
    await startSingleFromThree(
      { taskId: 2284, meta: { ...meta, mocks: [], rejections: [] }, comments: [comment] },
      { id: 'mock-1', summary: '案', html: '<p>a</p>' },
    );
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]).toContain(BODY);
  });

  for (const { name, dir, rule } of PROJECTS) {
    it.each(REDRAWS)(`a single re-draw carries the checklist: $key, ${name}`, async (redraw) => {
      row.workingDirectory = dir();
      row.workflowStatus = 'awaiting_question';
      transitions.push({
        cause: 'screen_mock_question',
        metadata: JSON.stringify({
          previousStatus: 'research_done',
          kind: 'execution_continuation',
          round: 1,
          questionId: 'screen-mock-r1',
          ...redraw.meta,
        }),
      });
      await applyQuestionAnswerByKind({
        taskId: 2284,
        actor: 'user',
        answer: '回答',
        sourceLabel: 'ユーザー選択',
        selections: [{ questionId: 'screen-mock-r1', selectedKey: redraw.key }],
        comments: redraw.comments,
      });
      expect(prompts()).toHaveLength(1);
      const [prompt] = prompts();
      expect(prompt).toContain('選ばれた1枚の作り直し');
      expect(prompt).toContain(HEADING);
      expect(prompt).toContain(BODY);
      if (rule) expect(prompt).toContain(rule);
      else expect(prompt).not.toContain('## デザインの決まり');
    });
  }
});

describe('UX checklist for the verifier', () => {
  it('verifier gets the checklist for a screen diff', async () => {
    for (const [language, heading] of [
      ['ja', '# 共通の点検項目'],
      ['en', '# Common UX checklist'],
    ] as const) {
      for (const kind of ['screen', 'unreadable'] as const) {
        screenKind = kind;
        const section = await buildChosenMockSection(2284, 'verifier', language);
        expect(section).toContain(heading);
        expect(section).toContain(BODY);
      }
      screenKind = 'none';
      expect(await buildChosenMockSection(2284, 'verifier', language)).toBe('');
    }
  });

  it('verifier goes on without an unreadable checklist', async () => {
    await useChecklist(join(project(), 'missing.md'));
    const captured = await buildChosenMockSection(2284, 'verifier', 'ja');
    expect(captured).toContain('# 画面の撮影');
    expect(captured).not.toContain('共通の点検項目');
    chosenRow = {
      metadata: JSON.stringify({ round: 1, mockId: 'b', summary: 's', html: '<p>a</p>' }),
    };
    const chosen = await buildChosenMockSection(2284, 'verifier', 'ja');
    expect(chosen).toContain('# 人が選んだ画面の案');
    expect(chosen).not.toContain('共通の点検項目');
    expect(warns.some((w) => w.includes('[ux-checklist]'))).toBe(true);
  });

  it('verifier gets the checklist for a chosen mock', async () => {
    screenKind = 'none';
    chosenRow = {
      metadata: JSON.stringify({ round: 1, mockId: 'b', summary: 's', html: '<p>a</p>' }),
    };
    const section = await buildChosenMockSection(2284, 'verifier', 'ja');
    expect(section).toContain('# 共通の点検項目');
    expect(section).toContain(BODY);
    for (const role of ['planner', 'implementer'] as const) {
      expect(await buildChosenMockSection(2284, role, 'ja')).not.toContain('共通の点検項目');
    }
  });
});

describe('UX checklist document', () => {
  it('the real checklist has three sourced items per reference', () => {
    const text = readFileSync(CHECKLIST, 'utf-8');
    for (const source of [
      'https://design.digital.go.jp/',
      'https://www.w3.org/TR/WCAG22/',
      'https://www.nngroup.com/articles/ten-usability-heuristics/',
    ]) {
      const items = text.split('\n').filter((l) => l.startsWith('- ') && l.includes(source));
      expect(items.length).toBeGreaterThanOrEqual(3);
    }
    expect(text.length).toBeLessThanOrEqual(8_000);
  });

  it('keeps CRLF and LF checklists as they are', async () => {
    const { readUxChecklist } = await import('./ux-checklist');
    const file = join(project(), 'c.md');
    await useChecklist(file);
    for (const text of ['- a\r\n- b\r\n', '- a\n- b\n']) {
      writeFileSync(file, text);
      expect(await readUxChecklist()).toBe(text);
    }
  });

  it('an empty or oversized checklist is handled', async () => {
    const { buildUxChecklistSection, readUxChecklist } = await import('./ux-checklist');
    const file = join(project(), 'c.md');
    await useChecklist(file);
    writeFileSync(file, ' \n\t\n');
    expect(await readUxChecklist()).toBeNull();
    expect(await buildUxChecklistSection('ja')).toBe('');
    expect(warns.some((w) => w.includes('[ux-checklist]'))).toBe(true);
    writeFileSync(file, 'x'.repeat(8_000));
    expect(await readUxChecklist()).toBe('x'.repeat(8_000));
    writeFileSync(file, 'x'.repeat(8_001));
    expect(await readUxChecklist()).toBe('x'.repeat(8_000));
  });
});
