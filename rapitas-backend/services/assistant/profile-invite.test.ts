/**
 * profile-invite.test
 *
 * The self-introduction interview is suggested once to a user without one,
 * and never again whatever they answer.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { currentWorkspaceId, runInWorkspace } from '../tenancy/workspace-context';

let profile: string | null = null;
let settingsFails = false;
let actionReadFails = false;
let recordFails = false;
let records: { capabilityId: string; status: string }[] = [];
let gate: Promise<void> = Promise.resolve();
let workspacesSeen: (number | null)[] = [];
let llmFails = false;
let cached: { content: string } | null = null;
let cachedWrites: string[] = [];
let saved: { role: string; content: string }[] = [];
let source: () => ReadableStream;

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    userSettings: {
      findFirst: async () => {
        workspacesSeen.push(currentWorkspaceId());
        if (settingsFails) throw new Error('settings down');
        return { id: 1, rapiProfile: profile };
      },
    },
    assistantAction: {
      findFirst: async () => {
        await gate;
        if (actionReadFails) throw new Error('actions down');
        return records[0] ?? null;
      },
      create: async ({ data }: { data: { capabilityId: string; status: string } }) => {
        if (recordFails) throw new Error('write down');
        records.push(data);
        return { id: records.length };
      },
    },
    project: { findMany: async () => [] },
    copilotMessage: {
      create: async ({ data }: { data: { role: string; content: string } }) => {
        saved.push(data);
        return data;
      },
      findMany: async () => [],
    },
    task: { findUnique: async () => null },
  },
}));
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async () => {
    if (llmFails) throw new Error('llm down');
    return { content: '回答', tokensUsed: 1 };
  },
  sendAIMessageStream: async () => source(),
}));
mock.module('../local-llm/response-cache', () => ({
  getCachedResponse: () => cached,
  setCachedResponse: (_key: string, content: string) => cachedWrites.push(content),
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

const { claimProfileInvite, PROFILE_INVITE_TEXT } = await import('./profile-invite');
const { sendCopilotMessage, streamCopilotMessage } = await import('../ai/copilot-chat-service');

const encoder = new TextEncoder();
const frames = (...list: string[]) =>
  new ReadableStream({
    start(controller) {
      for (const frame of list) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
const CONTENT = 'data: {"content":"回答"}\n\n';
const DONE = 'data: [DONE]\n\n';
const inviteFrame = () => `data: ${JSON.stringify({ content: `\n\n${PROFILE_INVITE_TEXT}` })}\n\n`;
const readAll = async (stream: ReadableStream) => new Response(stream).text();
const say = async (message: string, taskId?: number) =>
  (await sendCopilotMessage({ message, taskId })).content;
const invited = (text: string) => text.includes('自己紹介のインタビュー');

beforeEach(() => {
  profile = null;
  settingsFails = actionReadFails = recordFails = llmFails = false;
  records = [];
  gate = Promise.resolve();
  workspacesSeen = [];
  cached = null;
  cachedWrites = [];
  saved = [];
  source = () => frames(CONTENT, DONE);
});

describe('the invitation in a general conversation', () => {
  test('is appended once, recorded, and saved with the reply', async () => {
    const first = await say('こんにちは');
    expect(first).toBe(`回答\n\n${PROFILE_INVITE_TEXT}`);
    expect(records).toEqual([
      expect.objectContaining({ capabilityId: 'profile.invite', status: 'proposed' }),
    ]);
    expect(saved.at(-1)).toMatchObject({ role: 'assistant', content: first });
    expect(cachedWrites).toEqual(['回答']);
  });

  test.each(['はい、お願いします', 'いいえ、結構です', '今日の天気は？'])(
    'is not repeated after the answer %s',
    async (answer) => {
      await say('こんにちは');
      expect(await say(answer)).toBe('回答');
      expect(await readAll((await streamCopilotMessage({ message: answer })).stream)).toBe(
        CONTENT + DONE,
      );
      expect(records).toHaveLength(1);
    },
  );

  test('is not offered to someone with a self-introduction', async () => {
    profile = 'エンジニア';
    expect(await say('こんにちは')).toBe('回答');
    expect(records).toHaveLength(0);
  });

  test('treats a blank self-introduction as empty', async () => {
    profile = '  \n ';
    expect(invited(await say('こんにちは'))).toBe(true);
  });

  test('is not offered in a task conversation', async () => {
    expect(await say('相談', 5)).toBe('回答');
    expect(await readAll((await streamCopilotMessage({ message: '相談', taskId: 5 })).stream)).toBe(
      CONTENT + DONE,
    );
    expect(records).toHaveLength(0);
  });

  test('reaches a cached reply too', async () => {
    cached = { content: '前の回答' };
    expect(await say('こんにちは')).toBe(`前の回答\n\n${PROFILE_INVITE_TEXT}`);
    expect(await say('こんにちは')).toBe('前の回答');
  });

  test('is not used up when the model call fails', async () => {
    llmFails = true;
    await expect(say('こんにちは')).rejects.toThrow('llm down');
    expect(records).toHaveLength(0);
    llmFails = false;
    expect(invited(await say('こんにちは'))).toBe(true);
  });
});

describe('when something cannot be read or written', () => {
  test.each([
    ['the settings row', () => (settingsFails = true)],
    ['the action log', () => (actionReadFails = true)],
    ['the record', () => (recordFails = true)],
  ])('says nothing if %s fails', async (_what, arrange) => {
    arrange();
    expect(await say('こんにちは')).toBe('回答');
    expect(records).toHaveLength(0);
  });

  test('a failed attempt does not block the next one', async () => {
    actionReadFails = true;
    expect(await claimProfileInvite()).toBeNull();
    actionReadFails = false;
    expect(await claimProfileInvite()).toBe(PROFILE_INVITE_TEXT);
  });
});

describe('two messages at once', () => {
  test('offer it once', async () => {
    let release = () => {};
    gate = new Promise<void>((resolve) => (release = resolve));
    const both = Promise.all([claimProfileInvite(), claimProfileInvite()]);
    await Bun.sleep(5);
    release();
    expect(await both).toEqual([PROFILE_INVITE_TEXT, null]);
    expect(records).toHaveLength(1);
  });
});

describe('the streaming reply', () => {
  const open = async () => (await streamCopilotMessage({ message: 'こんにちは' })).stream;

  test('carries one invitation frame right before DONE', async () => {
    expect(await readAll(await open())).toBe(CONTENT + inviteFrame() + DONE);
    expect(await readAll(await open())).toBe(CONTENT + DONE);
    expect(records).toHaveLength(1);
  });

  test('finds DONE when it shares a chunk with content', async () => {
    source = () => frames(CONTENT + DONE);
    expect(await readAll(await open())).toBe(CONTENT + inviteFrame() + DONE);
  });

  test('records nothing when the stream ends in an error', async () => {
    const error = 'data: {"error":"boom"}\n\n';
    source = () => frames(CONTENT, error);
    expect(await readAll(await open())).toBe(CONTENT + error);
    expect(records).toHaveLength(0);
  });

  test('passes a cancel on to the source', async () => {
    let cancelled = false;
    source = () =>
      new ReadableStream({
        start: (controller) => controller.enqueue(encoder.encode(CONTENT)),
        cancel: () => {
          cancelled = true;
        },
      });
    const reader = (await open()).getReader();
    await reader.read();
    await reader.cancel();
    await Bun.sleep(5);
    expect(cancelled).toBe(true);
    expect(records).toHaveLength(0);
  });

  test('is not offered again after a cancel that followed the record', async () => {
    const reader = (await open()).getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    expect(records).toHaveLength(1);
    expect(await readAll(await open())).toBe(CONTENT + DONE);
  });

  test('reads in the caller workspace even though the stream is drained outside it', async () => {
    const stream = await runInWorkspace(7, open);
    workspacesSeen = [];
    await readAll(stream);
    expect(workspacesSeen).toEqual([7]);
  });
});
