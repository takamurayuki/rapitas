/**
 * companion-context.scenes.test
 *
 * Every scene where ラピ writes for the user receives the self-introduction,
 * the way of working and the current goals — and receives nothing, not even a
 * heading, when none of them is known.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let known = true;
let sent: { systemPrompt: string; content: string }[] = [];

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    userSettings: {
      findFirst: async () =>
        known ? { id: 1, rapiProfile: '紹介マーカー', rapiCharacter: '働き方マーカー' } : null,
    },
    project: {
      findMany: async () =>
        known
          ? [
              {
                name: '目標マーカー',
                milestones: [
                  {
                    name: '節目マーカー',
                    status: 'open',
                    dueDate: null,
                    acceptanceCriteria: null,
                    tasks: [
                      { status: 'done', updatedAt: new Date('2026-12-20T00:00:00Z') },
                      { status: 'todo', updatedAt: new Date('2026-12-01T00:00:00Z') },
                    ],
                  },
                ],
                tasks: [{ theme: { name: 'テーママーカー' } }],
                reflections: [
                  { weekStart: '2026-12-14', rating: 4, createdAt: new Date('2026-12-15') },
                ],
              },
            ]
          : [],
    },
    copilotMessage: { create: async () => ({}), findMany: async () => [] },
    task: { findUnique: async () => null },
    assistantAction: { findFirst: async () => ({ id: 1 }), create: async () => ({ id: 1 }) },
  },
}));

type Options = { systemPrompt: string; messages: { content: string }[] };
const record = (o: Options) =>
  sent.push({
    systemPrompt: o.systemPrompt,
    content: o.messages.map((m) => m.content).join('\n'),
  });
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: Options) => {
    record(o);
    return { content: '{}', tokensUsed: 0 };
  },
  sendAIMessageStream: async (o: Options) => {
    record(o);
    return new ReadableStream();
  },
}));
mock.module('../local-llm/response-cache', () => ({
  getCachedResponse: () => null,
  setCachedResponse: () => {},
  generateCacheKey: () => 'key',
}));
mock.module('../agents/agent-knowledge-sharing', () => ({
  gatherSharedKnowledge: () => Promise.resolve({}),
  formatKnowledgeContext: () => '',
  extractMethodFromVerify: () => [],
  updatePatternsFromExecution: () => Promise.resolve(),
}));
mock.module('../ai/copilot-intent-responder', () => ({
  matchCopilotIntent: () => null,
  respondToIntent: async () => null,
}));

const { sendCopilotMessage, streamCopilotMessage } = await import('../ai/copilot-chat-service');
const { TASK_COPILOT_SYSTEM_PROMPT, GENERAL_COPILOT_SYSTEM_PROMPT } =
  await import('../ai/copilot-system-prompts');
const { readTaskIntent } = await import('./intent-reader');
const { researchCandidates } = await import('./research');
const { draftRoadmap } = await import('./roadmap-draft');
const { COMPANION_CHAT_RULES, COMPANION_DRAFT_RULES, COMPANION_RESEARCH_RULES } =
  await import('./companion-context');

const WORLD = { themes: [], projects: [] };
const MARKERS = [
  '紹介マーカー',
  '働き方マーカー',
  '目標マーカー',
  '節目マーカー',
  'テーママーカー',
  '節目到達 0/1',
  'タスク完了 1/2',
  '最終活動 2026-12-20',
  '週の評価 4/5',
];
const HEADINGS = ['この人について（', 'この人の進め方・価値観（', 'この人の今の目標と節目'];

const SCENES: [string, () => Promise<unknown>, string | null][] = [
  ['会話（通常・一般）', () => sendCopilotMessage({ message: '相談' }), COMPANION_CHAT_RULES],
  [
    '会話（通常・タスク）',
    () => sendCopilotMessage({ message: '相談', taskId: 1 }),
    COMPANION_CHAT_RULES,
  ],
  ['会話（stream・一般）', () => streamCopilotMessage({ message: '相談' }), COMPANION_CHAT_RULES],
  [
    '会話（stream・タスク）',
    () => streamCopilotMessage({ message: '相談', taskId: 1 }),
    COMPANION_CHAT_RULES,
  ],
  ['タスクの下書き', () => readTaskIntent('走りたい', []), COMPANION_DRAFT_RULES],
  [
    '調べもの',
    () => researchCandidates({ goal: '教室を探す', axes: ['料金'] }),
    COMPANION_RESEARCH_RULES,
  ],
  ['ロードマップ（1回目）', () => draftRoadmap('走りたい', WORLD), null],
  [
    'ロードマップ（2回目）',
    () => draftRoadmap('走りたい', WORLD, { answers: [{ question: 'q', answer: 'a' }] }),
    null,
  ],
];

const given = () => `${sent[0].systemPrompt}\n${sent[0].content}`;

beforeEach(() => {
  sent = [];
});

describe.each(SCENES)('%s', (_name, run, rules) => {
  test('hands ラピ the profile, the character and the current goals', async () => {
    known = true;
    await run();
    expect(sent).toHaveLength(1);
    for (const marker of MARKERS) expect(given()).toContain(marker);
    if (rules) expect(sent[0].systemPrompt).toContain(rules);
  });

  test('adds no heading and no rule when nothing is known', async () => {
    known = false;
    await run();
    expect(sent).toHaveLength(1);
    // The roadmap's own system prompt names the heading, so look at the message.
    const text = rules ? given() : sent[0].content;
    for (const heading of HEADINGS) expect(text).not.toContain(heading);
    for (const rule of [COMPANION_CHAT_RULES, COMPANION_DRAFT_RULES, COMPANION_RESEARCH_RULES]) {
      expect(given()).not.toContain(rule);
    }
    expect(given()).not.toContain('利用者の前提');
  });
});

describe('when nothing is known', () => {
  test('the chat prompts are exactly the ones used before', async () => {
    known = false;
    await sendCopilotMessage({ message: '相談' });
    await sendCopilotMessage({ message: '相談', taskId: 1 });
    expect(sent.map((s) => s.systemPrompt)).toEqual([
      GENERAL_COPILOT_SYSTEM_PROMPT,
      TASK_COPILOT_SYSTEM_PROMPT,
    ]);
  });
});

describe('research', () => {
  test('forbids putting personal details into search terms or URLs', async () => {
    known = true;
    await researchCandidates({ goal: '教室を探す', axes: ['料金'] });
    expect(sent[0].systemPrompt).toContain('検索語');
    expect(sent[0].systemPrompt).toContain('WebFetch の URL');
    expect(sent[0].systemPrompt).toContain('個人の情報');
  });
});
