'use strict';
// copilot-chat-service
//
// AI copilot chat, routed to make the most of the subscription:
//   1. Deterministic template answer for common factual questions → instant, free
//   2. Response cache check (SQLite, 7-day TTL) → instant, free
//   3. Claude via the Claude Code CLI subscription (RAPITAS_AUX_AI=cli,
//      utils/ai-client's default) — Haiku for ordinary questions, Sonnet for
//      complex ones. No local LLM: Ollama's summarization quality was found
//      too unreliable for this feature and was dropped in favor of leaning
//      on the subscription, which already avoids per-token API billing.
//
// The complexity assessor decides Haiku vs Sonnet. Task context (description,
// comments, subtasks) PLUS knowledge-OS context (past success/failure
// patterns and related knowledge — the same context agents receive) is
// automatically injected so the copilot grounds answers in what the project
// has already learned, not just the current task in isolation.

import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { assessComplexity } from '../local-llm/complexity-assessor';
import { getCachedResponse, setCachedResponse } from '../local-llm/response-cache';
import { sendAIMessage, sendAIMessageStream } from '../../utils/ai-client';
import type { AIMessage } from '../../utils/ai-client';
// NOTE: Task context moved to its own module (companion stage 1 widened it with
// criteria, workflow stage, halt reason and recent transitions).
import { buildTaskContext, buildTaskContextWithMeta } from './copilot-task-context';
// NOTE: ラピ's note access (nav78 stage 1): selection, the setting and the cache rules.
import {
  finalizeNoteMemory,
  planNoteMemory,
  type NoteMemoryDeps,
  type NoteMemorySelection,
  type NoteReference,
} from './copilot-note-memory';
import { fitNotesToCliPrompt } from './copilot-note-fit';
import { isExplicitNoteRequest } from './copilot-note-memory-config';
import {
  copilotCacheKey,
  ideaExtractionInput,
  mayUseResponseCache,
  replyMetadata,
} from './copilot-chat-support';
import { isNoteMemoryEnabled } from '../notes/memory/note-memory-setting';
import { requestWorkspaceId } from '../notes/note-scope';
import { matchCopilotIntent, respondToIntent } from './copilot-intent-responder';
// NOTE: Task conversations and task-free conversations speak under different
// system prompts (see copilot-system-prompts for why).
import { selectCopilotSystemPrompt } from './copilot-system-prompts';
import { buildCompanionContext } from '../assistant/companion-context';
import { withProfileInvite, withProfileInviteStream } from '../assistant/profile-invite';
// NOTE: Links in a message are read by the backend (the model gets no fetch tool).
import {
  extractUrls,
  hasPageMarkers,
  preparePageReading,
  sanitizeReply,
  type PageReadingDeps,
} from './page-reading';

const log = createLogger('copilot-chat');

/**
 * Determine which Claude model to use based on message complexity. Always
 * routes to Claude (via the CLI subscription, see utils/ai-client) — no
 * local-LLM tier. Ollama was tried here previously but its summarization
 * quality wasn't reliable enough for a task-support feature, and since the
 * subscription already avoids per-token billing there's no cost reason to
 * fall back to a weaker model.
 */
export function selectModelTier(message: string): { model: string; tier: string } {
  const assessment = assessComplexity(
    { title: message.slice(0, 100), description: message },
    'researcher',
    message.length,
  );

  // Haiku for most conversational queries — faster, and plenty capable for
  // everyday questions.
  if (assessment.level !== 'high') {
    return { model: 'claude-haiku-4-5-20251001', tier: 'economy' };
  }

  // Sonnet for complex analysis.
  return { model: 'claude-sonnet-4-6', tier: 'standard' };
}

export interface CopilotChatOptions {
  message: string;
  taskId?: number;
  conversationHistory?: Array<{ role: string; content: string }>;
}

export interface CopilotChatResult {
  content: string;
  model: string;
  tier: string;
  cached: boolean;
  tokensUsed?: number;
  /**
   * The notes passed to the model for this reply (nav78 §2.5): exactly those,
   * in order. Shown by the app as 「回答時に渡したノート」, never in `content`.
   */
  references: NoteReference[];
}

/**
 * Send a copilot chat message. Checks the template-intent shortcut, then the
 * response cache, before calling Claude via the CLI subscription. A message
 * with a link skips both shortcuts: the pages are read and passed as data.
 * The user's notes are chosen and passed as data too (copilot-note-memory)
 * unless the workspace turned that off.
 *
 * @param options - The message, task and history / 発言・タスク・履歴
 * @param pageDeps - Injectable fetch, DNS and search for tests / テスト用の差し替え
 * @param noteDeps - Injectable note-selection hooks for tests / ノート選択のテスト用差し替え
 */
export async function sendCopilotMessage(
  options: CopilotChatOptions,
  pageDeps?: PageReadingDeps,
  noteDeps?: NoteMemoryDeps,
): Promise<CopilotChatResult> {
  const { message, taskId, conversationHistory = [] } = options;
  const hasLink = extractUrls(message).urls.length > 0;
  // Once a page has been read in this conversation, its text may steer later
  // replies too, so they are sanitised.
  const readBefore = hasPageMarkers(conversationHistory);
  // Off means "do not pass my notes", even when asked to (§2.2).
  const noteMemoryOn = await isNoteMemoryEnabled();
  const explicitNotes = noteMemoryOn && isExplicitNoteRequest(message);

  // 0. Deterministic template answer for common factual questions (subtask
  // progress, blocked reason, due/estimate, status/priority) — skips the
  // LLM entirely, so it costs neither local-model inference nor Claude Code
  // CLI subscription usage. Falls through to the normal cascade below when
  // the message isn't a recognized intent, or the DB has nothing to say.
  // An explicit ask for notes wins over the template answer (§2.2).
  if (taskId && !hasLink && !explicitNotes) {
    const intent = matchCopilotIntent(message);
    if (intent) {
      const templated = await respondToIntent(intent, taskId);
      if (templated) {
        await saveCopilotMessage('user', message, taskId);
        await saveCopilotMessage('assistant', templated, taskId);
        return {
          content: templated,
          model: 'template',
          tier: 'free',
          cached: false,
          references: [],
        };
      }
    }
  }

  // Build context
  let contextPrompt = message;
  let includesRelatedKnowledge = false;
  if (taskId) {
    const built = await buildTaskContextWithMeta(taskId);
    includesRelatedKnowledge = built.includesRelatedKnowledge;
    if (built.context) {
      contextPrompt = `${built.context}\n\n---\nユーザー: ${message}`;
    }
  }

  // Notes are planned after the task context (§2.3). Their text is read again
  // only at the end, just before the model call, so a delete, move, unlink or
  // rewrite during the page fetch or the companion read is not injected.
  const notePlan = noteMemoryOn
    ? await safely('plan', () =>
        planNoteMemory({ message, conversationHistory, taskId, explicit: explicitNotes }, noteDeps),
      )
    : null;

  const pages = hasLink ? await preparePageReading(message, pageDeps) : null;
  const companion = await buildCompanionContext();

  // The model's input for a given set of notes: task context and message, then
  // the notes, then the pages.
  const render = (selected: NoteMemorySelection | null) => {
    let prompt = contextPrompt;
    if (selected?.block) prompt = `${prompt}\n\n---\n${selected.block}`;
    if (pages) prompt = `${prompt}\n\n---\n${pages.contextBlock}`;
    const messages: AIMessage[] = [
      ...conversationHistory.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
      { role: 'user' as const, content: prompt },
    ];
    const withNotes = (selected?.references.length ?? 0) > 0;
    return {
      prompt,
      messages,
      systemPrompt: selectCopilotSystemPrompt(taskId, !!pages, companion, withNotes),
    };
  };

  // Step 6 — the last await before the model call (§2.3, §2.8).
  const rechecked = notePlan
    ? await safely('re-check', () => finalizeNoteMemory(notePlan, noteDeps))
    : null;
  // The CLI route cuts an over-long input from the tail; a note that would
  // not reach the model whole must not be in the references either.
  const notes = rechecked ? fitNotesToCliPrompt(rechecked, render) : null;
  const references = notes?.references ?? [];
  const { prompt: finalPrompt, messages, systemPrompt } = render(notes);
  const finalize = (reply: string) =>
    pages
      ? pages.finalizeReply(reply)
      : readBefore || references.length > 0
        ? sanitizeReply(reply)
        : reply;

  // 1. Check cache. The system prompt is part of the key, so task and
  // task-free answers to the same message never share an entry. Nothing that
  // passes notes reads it, so no await sits between the re-check and the call.
  const useCache = mayUseResponseCache({
    withPages: !!pages,
    noteCount: references.length,
    includesRelatedKnowledge,
    historyLength: conversationHistory.length,
  });
  const cacheKey = useCache
    ? copilotCacheKey(systemPrompt, finalPrompt, requestWorkspaceId())
    : null;
  const cachedEntry = cacheKey ? getCachedResponse(cacheKey) : null;
  if (cachedEntry) {
    log.debug('Cache hit for copilot message');
    const content = await withProfileInvite(finalize(cachedEntry.content), taskId);
    await saveCopilotMessage('user', message, taskId);
    await saveCopilotMessage('assistant', content, taskId);
    return { content, model: 'cache', tier: 'free', cached: true, references: [] };
  }

  // 2. Select model
  const { model, tier } = selectModelTier(message);

  log.info({ model, tier, messageLength: message.length }, 'Copilot routing');

  if (references.length > 0) {
    // Real-device checks of §4.1 read what the model was given from this log.
    log.debug({ systemPrompt, messages, references }, 'Copilot input with notes');
  }

  // 4. Call LLM
  const response = await sendAIMessage({
    provider: 'claude',
    model,
    messages,
    systemPrompt,
    maxTokens: tier === 'economy' && !pages ? 800 : 2000,
  });

  const reply = finalize(response.content);

  // 5. Cache the response
  if (cacheKey) {
    setCachedResponse(cacheKey, reply, response.tokensUsed || 0, 'claude', model);
  }
  // Appended after caching: a cached reply must not carry the one-time invitation.
  const content = await withProfileInvite(reply, taskId);

  // 6. Save to DB
  await saveCopilotMessage('user', message, taskId);
  await saveCopilotMessage('assistant', content, taskId, replyMetadata(references));

  // 7. Extract ideas periodically from longer conversations (fire-and-forget).
  // Page- and note-derived text must not file ideas on the user's behalf, so
  // such requests skip it and the rest read only the user's own turns.
  if (
    !pages &&
    references.length === 0 &&
    conversationHistory.length >= 5 &&
    conversationHistory.length % 5 === 0
  ) {
    const ownTurns = ideaExtractionInput(conversationHistory);
    import('../memory/idea-extractor')
      .then(({ extractIdeasFromCopilotChat }) => {
        extractIdeasFromCopilotChat(ownTurns, taskId).catch(() => {});
      })
      .catch(() => {});
  }

  return {
    content,
    model,
    tier,
    cached: false,
    tokensUsed: response.tokensUsed,
    references,
  };
}

/** Note selection must never fail the chat: on error, no notes are passed. */
async function safely<T>(phase: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    log.warn({ err, phase }, 'Note selection failed; answering without notes');
    return null;
  }
}

/**
 * Stream a copilot chat response. Uses the same task / task-free prompt split
 * as sendCopilotMessage. Streams bypass the response cache entirely.
 */
export async function streamCopilotMessage(
  options: CopilotChatOptions,
): Promise<{ stream: ReadableStream; model: string; tier: string }> {
  const { message, taskId, conversationHistory = [] } = options;

  let contextPrompt = message;
  if (taskId) {
    const context = await buildTaskContext(taskId);
    if (context) {
      contextPrompt = `${context}\n\n---\nユーザー: ${message}`;
    }
  }

  const { model, tier } = selectModelTier(message);

  const messages: AIMessage[] = [
    ...conversationHistory.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
    { role: 'user' as const, content: contextPrompt },
  ];

  await saveCopilotMessage('user', message, taskId);

  const stream = await sendAIMessageStream({
    provider: 'claude',
    model,
    messages,
    systemPrompt: selectCopilotSystemPrompt(taskId, false, await buildCompanionContext()),
    maxTokens: tier === 'economy' ? 800 : 2000,
  });

  return { stream: withProfileInviteStream(stream, taskId), model, tier };
}

/** Save a copilot message to DB; `metadata` is the references JSON when notes were passed. */
async function saveCopilotMessage(
  role: 'user' | 'assistant',
  content: string,
  taskId?: number,
  metadata?: string,
): Promise<void> {
  try {
    await prisma.copilotMessage.create({
      data: { taskId: taskId ?? null, role, content, ...(metadata ? { metadata } : {}) },
    });
  } catch (err) {
    log.warn({ err }, 'Failed to save copilot message');
  }
}

/**
 * Get chat history for a task: the newest `limit` messages, returned oldest first.
 *
 * Fetches newest-first and reverses, so a task with more than `limit` messages
 * keeps its latest exchanges (callers send the tail as conversation context).
 * `id` breaks ties between messages saved in the same millisecond.
 */
export async function getCopilotHistory(taskId: number, limit = 50) {
  const newestFirst = await prisma.copilotMessage.findMany({
    where: { taskId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
  });
  return newestFirst.reverse();
}
