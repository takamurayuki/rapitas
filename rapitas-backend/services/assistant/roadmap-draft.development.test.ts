/**
 * roadmap-draft.development.test
 *
 * Roadmap steps are checked with development rules only when the chosen theme
 * is a development theme (Theme.isDevelopment).
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    userSettings: { findFirst: async () => null },
    project: { findMany: async () => [] },
  },
}));

let reply = '{}';
let sentContent = '';
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: { messages: { content: string }[] }) => {
    sentContent = o.messages.map((m) => m.content).join('\n');
    return { content: reply, tokensUsed: 0 };
  },
}));
mock.module('../system/rapi-profile-store', () => ({
  MAX_RAPI_PROFILE_LENGTH: 1200,
  readRapiProfile: async () => null,
  writeRapiProfile: async () => {},
  readRapiCharacter: async () => null,
  writeRapiCharacter: async () => {},
}));

const { draftRoadmap } = await import('./roadmap-draft');
const { resolveSteps } = await import('./roadmap-resolve');

const THEMES = [
  { id: 1, name: 'rapitas', description: 'app', isDevelopment: true },
  { id: 2, name: '成長', description: 'life', isDevelopment: false },
  { id: 3, name: '旧', description: null },
];

const draftWith = async (themeChoice: unknown, themes = THEMES) => {
  reply = JSON.stringify({
    goal: '目標',
    themeChoice,
    projectChoice: { kind: 'none' },
    steps: [
      { title: '技術の棚卸し', action: '使える技術を一覧にして整理する', done: ['一覧を作る'] },
    ],
  });
  const d = await draftRoadmap(
    'x をやりたい',
    { themes, projects: [] },
    { answers: [{ question: 'q', answer: 'a' }] },
  );
  const step = d!.steps[0];
  return {
    codes: (step.criteriaItems ?? []).flatMap((i) => (i.issues ?? []).map((x) => x.code)),
    reasons: step.criteriaQuality?.reasons ?? [],
  };
};

beforeEach(() => {
  sentContent = '';
});

describe('roadmap step criteria by theme kind', () => {
  test('場面1: existing かつ開発は no_check_method が出る', async () => {
    const r = await draftWith({ kind: 'existing', id: 1 });
    expect(r.codes).toContain('no_check_method');
  });

  test('場面2: existing かつ非開発は開発向けの指摘が出ない', async () => {
    const r = await draftWith({ kind: 'existing', id: 2 });
    expect(r.codes).not.toContain('no_check_method');
    expect(r.reasons.some((x) => x.includes('達成すべきゴール'))).toBe(false);
  });

  test('場面3: new は開発向けの指摘が出ない', async () => {
    const r = await draftWith({ kind: 'new', name: '新テーマ' });
    expect(r.codes).not.toContain('no_check_method');
  });

  test('existing で isDevelopment が欠落なら開発扱い', async () => {
    const r = await draftWith({ kind: 'existing', id: 3 });
    expect(r.codes).toContain('no_check_method');
  });

  test('架空の id は new として非開発で点検される', async () => {
    const r = await draftWith({ kind: 'existing', id: 999, name: '幻' });
    expect(r.codes).not.toContain('no_check_method');
  });

  test('none は従来どおり開発向けの点検', async () => {
    const r = await draftWith({ kind: 'none' });
    expect(r.codes).toContain('no_check_method');
  });

  test('draftRoadmap に isDevelopment つきのテーマが届く', async () => {
    const r = await draftWith({ kind: 'existing', id: 2 });
    // The flag reached the check (no development finding) yet is not shown to the model.
    expect(r.codes).not.toContain('no_check_method');
    expect(sentContent).toContain('成長');
    expect(sentContent).not.toContain('isDevelopment');
  });
});

describe('resolveSteps entry', () => {
  const steps = [{ title: '技術の棚卸し', action: '使える技術を整理する', done: ['一覧を作る'] }];
  const codesOf = (isDevelopment?: boolean) =>
    resolveSteps(steps, {
      today: new Date('2026-12-21T00:00:00Z'),
      ...(isDevelopment !== undefined ? { isDevelopment } : {}),
    })[0].criteriaItems!.flatMap((i) => (i.issues ?? []).map((x) => x.code));

  test('場面2: existing かつ非開発は開発向けの指摘が出ない', () => {
    expect(codesOf(false)).not.toContain('no_check_method');
    expect(codesOf(true)).toContain('no_check_method');
    expect(codesOf()).toContain('no_check_method');
  });
});
