/**
 * copilot-note-chat test setup
 *
 * Registers the module mocks the sendCopilotMessage note-access tests share
 * (database, logger, AI client, response cache, knowledge, intents, idea
 * extraction, profile invite) and returns the handles the tests observe:
 * what the model was given (§4.1 observation (i)), the cache rows ((iii)) and
 * the idea-extraction input. Call it before importing copilot-chat-service.
 * Not a test file itself.
 */
import { mock } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import {
  emptyDb,
  fakePrisma,
  silentLoggerModule,
  type FakeDb,
} from './copilot-note-memory.test-helpers';

/** What the model was sent. */
export interface SentRequest {
  systemPrompt: string;
  messages: Array<{ role: string; content: string }>;
}

// NOTE: URL.pathname yields `/C:/...` on Windows, which mock.module never matches.
const at = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

/**
 * Register the mocks.
 *
 * @returns Handles onto the fakes / 差し替えの操作口
 */
export function setupNoteChatMocks() {
  // The companion context reads profile files from here; keep the user's own out.
  process.env.RAPITAS_DATA_DIR = mkdtempSync(join(tmpdir(), 'rapitas-note-chat-'));
  const state = {
    db: emptyDb() as FakeDb,
    answer: 'モデルの回答',
    relevantKnowledge: [] as Array<{ category: string; title: string; content: string }>,
    intent: null as string | null,
  };
  const sent: SentRequest[] = [];
  /** Stand-in for the `llm_cache` table: hash → stored reply. */
  const cacheRows = new Map<string, { content: string; tokensUsed: number }>();
  const ideaInputs: Array<Array<{ role: string; content: string }>> = [];
  const intentAnswers: string[] = [];

  const prisma = new Proxy({}, { get: (_target, key) => Reflect.get(fakePrisma(state.db), key) });
  mock.module(at('../../../config/database.ts'), () => ({
    prisma,
    ensureDatabaseConnection: async () => {},
  }));
  mock.module(at('../../../config/logger.ts'), () => silentLoggerModule());
  // NOTE: page-reading's fetcher imports the HTTP error classes, whose module
  // builds an Elysia plugin at load. Nothing here is HTTP, so a stub keeps
  // these tests independent of the web framework.
  mock.module('elysia', () => {
    class Elysia {
      onError() {
        return this;
      }
    }
    return { Elysia, t: {} };
  });
  mock.module(at('../../../utils/ai-client/index.ts'), () => ({
    sendAIMessage: async (req: SentRequest) => {
      sent.push(req);
      return { content: state.answer, tokensUsed: 1 };
    },
    sendAIMessageStream: async () => new ReadableStream(),
  }));
  mock.module(at('../../local-llm/response-cache.ts'), () => ({
    // Same formula as the real generateCacheKey.
    generateCacheKey: (
      provider: string,
      model: string,
      systemPrompt: string | undefined,
      messages: Array<{ role: string; content: string }>,
    ) =>
      createHash('sha256')
        .update(JSON.stringify({ provider, model, systemPrompt: systemPrompt || '', messages }))
        .digest('hex'),
    getCachedResponse: (hash: string) => cacheRows.get(hash) ?? null,
    setCachedResponse: (hash: string, content: string, tokensUsed: number) => {
      cacheRows.set(hash, { content, tokensUsed });
    },
  }));
  mock.module(at('../../agents/agent-knowledge-sharing.ts'), () => ({
    gatherSharedKnowledge: async () => ({
      warnings: [],
      patterns: [],
      relevantKnowledge: state.relevantKnowledge,
      promptEvolutions: [],
    }),
    formatKnowledgeContext: (k: { relevantKnowledge: Array<{ title: string }> }) =>
      k.relevantKnowledge.length > 0
        ? `📚 関連する既存ナレッジ:\n${k.relevantKnowledge.map((r) => `- ${r.title}`).join('\n')}`
        : '',
    extractMethodFromVerify: () => [],
    updatePatternsFromExecution: async () => {},
  }));
  mock.module(at('../copilot-intent-responder.ts'), () => ({
    matchCopilotIntent: () => state.intent,
    respondToIntent: async () => {
      intentAnswers.push('定型回答');
      return '定型回答';
    },
  }));
  mock.module(at('../../memory/idea-extractor.ts'), () => ({
    extractIdeasFromCopilotChat: async (history: Array<{ role: string; content: string }>) => {
      ideaInputs.push(history);
    },
  }));
  mock.module(at('../../assistant/profile-invite.ts'), () => ({
    PROFILE_INVITE_TEXT: '',
    claimProfileInvite: async () => null,
    withProfileInvite: async (reply: string) => reply,
    withProfileInviteStream: (stream: ReadableStream) => stream,
  }));
  return { state, sent, cacheRows, ideaInputs, intentAnswers };
}

/** The NOTE-DATA sections of a model input: heading line and excerpt. */
export function noteSections(input: string): Array<{ heading: string; excerpt: string }> {
  const out: Array<{ heading: string; excerpt: string }> = [];
  const re = /<<<NOTE-DATA (\S+)>>>\n([^\n]*)\n([\s\S]*?)\n<<<END-NOTE-DATA \1>>>/g;
  for (const m of input.matchAll(re)) out.push({ heading: m[2], excerpt: m[3] });
  return out;
}
