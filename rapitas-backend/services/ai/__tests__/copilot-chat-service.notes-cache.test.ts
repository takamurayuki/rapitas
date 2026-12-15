/**
 * copilot-chat-service response-cache tests (nav78 design §2.6, §4.1
 * conditions 8–10)
 *
 * The cache is the module's interface over a Map standing in for the
 * `llm_cache` table (one entry per hash) with the real key formula: the real
 * module has no injectable path and always opens the app's shared database,
 * which a test must not write to.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { setupNoteChatMocks } from './copilot-note-chat.test-setup';
import { E, emptyDb, linkToTask, seedKeywordNotes } from './copilot-note-memory.test-helpers';

const h = setupNoteChatMocks();
const { sendCopilotMessage } = await import('../copilot-chat-service');
const { selectCopilotSystemPrompt } = await import('../copilot-system-prompts');
const { ensureNoteLexicalIndex, resetNoteLexicalIndexes } =
  await import('../../notes/memory/note-lexical-index');
const { runInWorkspace } = await import('../../tenancy/workspace-context');

/** §4.1 condition 9's fixed message: no task, no history, no page. */
const PLAIN = '今日の作業を始める前に確認することは？';

const inWs = <T>(ws: number | null, fn: () => Promise<T>) =>
  ws === null ? fn() : runInWorkspace(ws, fn);
const ask = (ws: number | null, opts: Parameters<typeof sendCopilotMessage>[0]) =>
  inWs(ws, async () => {
    await ensureNoteLexicalIndex(ws);
    return sendCopilotMessage(opts);
  });
const twice = async (ws: number | null, opts: Parameters<typeof sendCopilotMessage>[0]) => [
  (await ask(ws, opts)).cached,
  (await ask(ws, opts)).cached,
];

beforeEach(() => {
  h.state.db = emptyDb();
  h.state.relevantKnowledge = [];
  h.sent.length = 0;
  h.cacheRows.clear();
  resetNoteLexicalIndexes();
});

describe('condition 8 — requests kept out of the cache', () => {
  test('notes passed: no row written, second request not cached', async () => {
    seedKeywordNotes(h.state.db, 1, 3);
    expect(await twice(1, { message: E })).toEqual([false, false]);
    expect(h.cacheRows.size).toBe(0);
  });

  test('related knowledge in the task context: no row, not cached', async () => {
    linkToTask(h.state.db, 4, 1, []);
    h.state.relevantKnowledge = [{ category: 'c', title: '既存ナレッジ', content: 'x' }];
    expect(await twice(1, { message: PLAIN, taskId: 4 })).toEqual([false, false]);
    expect(h.cacheRows.size).toBe(0);
    expect(h.sent.at(-1)!.messages.at(-1)!.content).toContain('関連する既存ナレッジ');
  });

  test('a task context without related knowledge still uses the cache', async () => {
    linkToTask(h.state.db, 4, 1, []);
    expect(await twice(1, { message: PLAIN, taskId: 4 })).toEqual([false, true]);
    expect(h.cacheRows.size).toBe(1);
  });

  test('conversation history passed: no row, not cached', async () => {
    const conversationHistory = [
      { role: 'user', content: '前の質問' },
      { role: 'assistant', content: '前の回答' },
    ];
    expect(await twice(1, { message: PLAIN, conversationHistory })).toEqual([false, false]);
    expect(h.cacheRows.size).toBe(0);
  });
});

describe('condition 9 — the cache is split by workspace', () => {
  test('A hits on its second request; B and the NULL partition start cold', async () => {
    expect(await twice(1, { message: PLAIN })).toEqual([false, true]);
    expect((await ask(2, { message: PLAIN })).cached).toBe(false);
    expect((await ask(null, { message: PLAIN })).cached).toBe(false);
    expect(h.cacheRows.size).toBe(3);
    expect((await ask(null, { message: PLAIN })).cached).toBe(true);
  });

  test('a row under the old workspace-less key is never hit', async () => {
    const oldKey = createHash('sha256')
      .update(
        JSON.stringify({
          provider: 'copilot',
          model: 'auto',
          systemPrompt: selectCopilotSystemPrompt(undefined, false, ''),
          messages: [{ role: 'user', content: PLAIN }],
        }),
      )
      .digest('hex');
    h.cacheRows.set(oldKey, { content: '旧キーの回答', tokensUsed: 1 });
    for (const ws of [1, 2, null]) {
      const out = await ask(ws, { message: PLAIN });
      expect(out.cached).toBe(false);
      expect(out.content).not.toBe('旧キーの回答');
    }
    // The old key was built from the very prompt and input these requests use.
    expect(h.sent.at(-1)!.systemPrompt).toBe(selectCopilotSystemPrompt(undefined, false, ''));
    expect(h.sent.at(-1)!.messages.at(-1)!.content).toBe(PLAIN);
  });
});

describe('condition 10 — cacheable requests behave as before', () => {
  test('the same request twice in one workspace: the second is cached', async () => {
    expect(await twice(1, { message: PLAIN })).toEqual([false, true]);
    expect(await twice(null, { message: '別の質問ですが手順は？' })).toEqual([false, true]);
  });
});
