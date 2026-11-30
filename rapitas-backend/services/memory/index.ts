/**
 * Memory / Knowledge Management System - Exports
 */

// Types
export type * from './types';

// Core services
export { appendEvent, queryEvents } from './timeline';
export { MemoryJournal } from './streaming_journal';
export { MemoryTaskQueueProcessor } from './task_queue';

// Knowledge lifecycle
export { runConsolidation, getConsolidationRuns } from './consolidation';
export { runForgettingSweep, boostDecayOnAccess } from './forgetting';
export { distillFromExecution } from './distillation';
export { triggerReconsolidation } from './reconsolidation';
export { validateEntry, revalidatePendingBacklog } from './validation';
export { drainStaleConflicts, revalidateStaleConflicts } from './contradiction-sweep';
export {
  detectContradictions,
  resolveContradiction,
  getUnresolvedContradictions,
} from './contradiction';

// RAG
export { generateEmbedding, generateEmbeddings } from './rag/embedding';
export {
  upsertEmbedding,
  deleteEmbedding,
  searchSimilar,
  getEmbeddingCount,
  closeVectorDb,
} from './rag/vector-index';
export { vectorSearch, searchKnowledge } from './rag/search';
export { buildRAGContext, buildTaskRAGContext } from './rag/context-builder';
export { searchKnowledgeHybrid } from './recall/hybrid-search';

// Stats (moved out of this file to keep it under the size limit)
export { getKnowledgeStats } from './knowledge-stats';

// Utils
export { createContentHash, cosineSimilarity } from './utils';

// --- Memory System Singleton ---
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { MemoryJournal } from './streaming_journal';
import { MemoryTaskQueueProcessor } from './task_queue';
import { generateEmbedding } from './rag/embedding';
import { upsertEmbedding, deleteEmbedding } from './rag/vector-index';
import { validateEntry } from './validation';
import { detectContradictions } from './contradiction';
import { runConsolidation } from './consolidation';
import { runForgettingSweep, boostDecayOnAccess } from './forgetting';
import { distillFromExecution } from './distillation';
import { findSemanticDuplicate, findLexicalDuplicate } from './dedup';
import { runReindexBatch, maybeEnqueueReindex } from './rag/reindex';
import { invalidateLexicalIndex } from './recall/lexical-index';
import { createContentHash, parseTagsAsStrings } from './utils';
import { appendEvent } from './timeline';
import {
  isCurrentLesson,
  SUPERVISOR_LESSON_SOURCE,
  type LessonVersion,
} from './supervisor-lesson-version';
import { getInsensitiveMode } from '../../config/db-provider';
import type {
  CreateKnowledgeEntryInput,
  UpdateKnowledgeEntryInput,
  KnowledgeListOptions,
} from './types';

const log = createLogger('memory:system');

// Queue worker singleton
export const memoryTaskQueue = new MemoryTaskQueueProcessor();

/**
 * Initialize the memory system. Called at server startup.
 */
export async function initializeMemorySystem(): Promise<void> {
  // 1. Journal recovery
  const recovered = await MemoryJournal.recover();
  if (recovered > 0) {
    log.info({ recovered }, 'Journal entries recovered');
  }

  // 1.5. Reap `processing` rows orphaned by a prior restart/crash, before this
  // process's own worker ever runs processNext() — every matching row is
  // unambiguously stale at this point.
  const reaped = await memoryTaskQueue.reapStuckProcessing();
  if (reaped.reapedToPending + reaped.reapedToDeadLetter > 0) {
    log.info(reaped, 'Stuck memory task queue rows reaped on startup');
  }

  // 2. Register task handlers
  memoryTaskQueue.registerHandler('embed', async (payload) => {
    const { entryId, title, content, lessonVersion } = payload as {
      entryId: number;
      title?: string;
      content: string;
      lessonVersion?: LessonVersion;
    };
    const row = await prisma.knowledgeEntry.findUnique({ where: { id: entryId } });
    if (!row) return;
    const lesson = row.sourceType === SUPERVISOR_LESSON_SOURCE;
    if (lessonVersion && !lesson) return;
    if (
      lesson &&
      (!isCurrentLesson(row, lessonVersion) ||
        row.content !== content ||
        (title !== undefined && row.title !== title))
    )
      return;
    // Title + content (title optional for rows queued before this change); the
    // stored model name is the one ACTUALLY used, never a hard-coded default.
    const heading = lesson ? row.title : title;
    const text = heading ? `${heading}\n${content}` : content;
    const { embedding, model } = await generateEmbedding(text, 'passage');
    if (lesson) {
      const latest = await prisma.knowledgeEntry.findUnique({ where: { id: entryId } });
      if (!latest || !isCurrentLesson(latest, row)) return;
    }
    upsertEmbedding(entryId, embedding, content.slice(0, 200), model);
  });

  // Full re-embedding after an embedding-model switch (chunked, resumable).
  memoryTaskQueue.registerHandler('reembed', async (payload) => {
    const { maxEntries } = payload as { maxEntries?: number };
    await runReindexBatch(typeof maxEntries === 'number' ? { maxEntries } : {});
  });

  memoryTaskQueue.registerHandler('validate', async (payload) => {
    const { entryId, lessonVersion } = payload as {
      entryId: number;
      lessonVersion?: LessonVersion;
    };
    await validateEntry(entryId, lessonVersion);
  });

  memoryTaskQueue.registerHandler('detect_contradiction', async (payload) => {
    const { entryId, lessonVersion } = payload as {
      entryId: number;
      lessonVersion?: LessonVersion;
    };
    await detectContradictions(entryId, lessonVersion);
  });

  memoryTaskQueue.registerHandler('consolidate', async () => {
    await runConsolidation();
  });

  memoryTaskQueue.registerHandler('forget_sweep', async () => {
    await runForgettingSweep();
  });

  memoryTaskQueue.registerHandler('distill', async (payload) => {
    const { executionId } = payload as { executionId: number };
    await distillFromExecution(executionId);

    // After distillation, update inter-agent knowledge sharing patterns
    try {
      const { updatePatternsFromExecution } = await import('../agents/agent-knowledge-sharing');
      const exec = await prisma.agentExecution.findUnique({
        where: { id: executionId },
        include: { session: { include: { config: { select: { taskId: true } } } } },
      });
      if (exec?.session?.config?.taskId) {
        await updatePatternsFromExecution(
          exec.session.config.taskId,
          exec.status === 'completed',
          executionId,
        );
      }
    } catch (err) {
      log.warn({ err, executionId }, 'Failed to update patterns from execution');
    }
  });

  // 2.5. Queue a re-index when the loaded model differs from the index (not
  // awaited: loading the model must not delay server startup).
  void maybeEnqueueReindex(memoryTaskQueue).catch((err: unknown) => {
    log.warn({ err }, 'Auto re-index check failed');
  });

  // 3. Start queue worker
  memoryTaskQueue.start();

  // 4. Journal checkpoint
  await MemoryJournal.checkpoint();

  log.info('Memory system initialized');
}

/**
 * Shut down the memory system.
 */
export function shutdownMemorySystem(): void {
  memoryTaskQueue.stop();
  log.info('Memory system shut down');
}

// --- Knowledge Entry CRUD ---

/**
 * Create a knowledge entry, then queue validation + embedding in the background.
 */
export async function createKnowledgeEntry(input: CreateKnowledgeEntryInput) {
  const contentHash = createContentHash(input.content);

  // De-dup at the write: an exact-hash or semantic duplicate REINFORCES the
  // existing entry instead of storing a paraphrase (the brain strengthens a
  // memory on corroboration rather than keeping N copies of one fact). This is
  // the source-level cure for knowledge-base bloat. Best-effort — any failure
  // falls through to a normal insert.
  const exact = await prisma.knowledgeEntry
    .findFirst({
      where: { contentHash, forgettingStage: { not: 'archived' } },
      select: { id: true },
    })
    .catch(() => null);
  if (exact) {
    await boostDecayOnAccess(exact.id, 0.1).catch(() => {});
    const existing = await prisma.knowledgeEntry.findUnique({ where: { id: exact.id } });
    if (existing) return existing;
  }
  // Two-channel dedup: embedding cosine misses Japanese paraphrases, so the
  // lexical bigram check backs it up (same lesson reworded = reinforce, not insert).
  // Same `title\ncontent` shape as the stored embeddings so the cosine compares
  // like with like.
  const dupId =
    (await findSemanticDuplicate(`${input.title}\n${input.content}`)) ??
    (await findLexicalDuplicate(input.title, input.content));
  if (dupId != null) {
    await boostDecayOnAccess(dupId, 0.1).catch(() => {});
    const existing = await prisma.knowledgeEntry.findUnique({ where: { id: dupId } });
    if (existing) return existing;
  }

  const entry = await prisma.knowledgeEntry.create({
    data: {
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      title: input.title,
      content: input.content,
      contentHash,
      category: input.category ?? 'general',
      tags: JSON.stringify(input.tags ?? []),
      confidence: input.confidence ?? 1.0,
      themeId: input.themeId,
      taskId: input.taskId,
      sourceRef: input.sourceRef,
      applicabilityConditions: input.applicabilityConditions,
      expiresAt: input.expiresAt,
      counterEvidence: input.counterEvidence,
    },
  });

  await appendEvent({
    eventType: 'knowledge_created',
    payload: { entryId: entry.id, sourceType: input.sourceType, category: entry.category },
  });
  // The lexical recall index is TTL-cached; drop it so the new lesson is
  // recallable by the next task instead of after the TTL.
  invalidateLexicalIndex();

  // Queue background embedding + validation + contradiction detection
  await memoryTaskQueue.enqueue(
    'embed',
    { entryId: entry.id, title: input.title, content: input.content },
    10,
  );
  await memoryTaskQueue.enqueue('validate', { entryId: entry.id }, 5);
  await memoryTaskQueue.enqueue('detect_contradiction', { entryId: entry.id }, 3);

  return entry;
}

/**
 * Update a knowledge entry, then re-validate and re-embed if content changed.
 */
export async function updateKnowledgeEntry(id: number, input: UpdateKnowledgeEntryInput) {
  const data: Record<string, unknown> = {};
  if (input.title !== undefined) data.title = input.title;
  if (input.content !== undefined) {
    data.content = input.content;
    data.contentHash = createContentHash(input.content);
    // Bump the version each time the content actually changes — the hash detects
    // WHETHER it changed, entryVersion counts HOW MANY times (audit + re-eval).
    data.entryVersion = { increment: 1 };
  }
  if (input.category !== undefined) data.category = input.category;
  if (input.tags !== undefined) data.tags = JSON.stringify(input.tags);
  if (input.confidence !== undefined) data.confidence = input.confidence;
  if (input.themeId !== undefined) data.themeId = input.themeId;
  if (input.taskId !== undefined) data.taskId = input.taskId;
  if (input.sourceRef !== undefined) data.sourceRef = input.sourceRef;
  if (input.applicabilityConditions !== undefined)
    data.applicabilityConditions = input.applicabilityConditions;
  if (input.expiresAt !== undefined) data.expiresAt = input.expiresAt;
  if (input.counterEvidence !== undefined) data.counterEvidence = input.counterEvidence;

  const entry = await prisma.knowledgeEntry.update({
    where: { id },
    data,
  });

  await appendEvent({
    eventType: 'knowledge_updated',
    payload: { entryId: id },
  });

  if (input.content !== undefined || input.title !== undefined) invalidateLexicalIndex();

  // Re-embed + re-validate if content changed
  if (input.content !== undefined) {
    await memoryTaskQueue.enqueue(
      'embed',
      { entryId: id, title: input.title ?? entry.title, content: input.content },
      10,
    );
    await memoryTaskQueue.enqueue('validate', { entryId: id }, 5);
    await memoryTaskQueue.enqueue('detect_contradiction', { entryId: id }, 3);
  }

  return entry;
}

/**
 * Archive a knowledge entry (soft delete).
 */
export async function archiveKnowledgeEntry(id: number) {
  const entry = await prisma.knowledgeEntry.update({
    where: { id },
    data: { forgettingStage: 'archived' },
  });

  deleteEmbedding(id);

  await appendEvent({
    eventType: 'knowledge_archived',
    payload: { entryId: id },
  });

  return entry;
}

/**
 * Pin a knowledge entry until a specified date.
 */
export async function pinKnowledgeEntry(id: number, until: Date) {
  return prisma.knowledgeEntry.update({
    where: { id },
    data: { pinnedUntil: until },
  });
}

/**
 * List knowledge entries with filtering, pagination, and sorting.
 */
export async function listKnowledgeEntries(options: KnowledgeListOptions = {}) {
  const {
    page = 1,
    limit = 20,
    sourceType,
    category,
    forgettingStage,
    validationStatus,
    themeId,
    search,
    sortBy = 'createdAt',
    sortOrder = 'desc',
  } = options;

  const where: Record<string, unknown> = {};
  if (sourceType) where.sourceType = sourceType;
  if (category) where.category = category;
  if (forgettingStage) where.forgettingStage = forgettingStage;
  if (validationStatus) where.validationStatus = validationStatus;
  if (themeId) where.themeId = themeId;
  if (search) {
    where.OR = [
      { title: { contains: search, ...getInsensitiveMode() } },
      { content: { contains: search, ...getInsensitiveMode() } },
    ];
  }

  const [entries, total] = await Promise.all([
    prisma.knowledgeEntry.findMany({
      where,
      orderBy: { [sortBy]: sortOrder },
      take: limit,
      skip: (page - 1) * limit,
    }),
    prisma.knowledgeEntry.count({ where }),
  ]);

  return {
    // NOTE: JSON.parse(e.tags) alone would return a raw object for a
    // hypothesis-sourced or corrupted-consolidation entry (see utils.ts's
    // parseTagsAsStrings doc) instead of the string[] every consumer
    // expects — that object then reaching the frontend as an array element
    // is what crashed KnowledgeEntryCard.tsx's tag pills.
    entries: entries.map((e) => ({ ...e, tags: parseTagsAsStrings(e.tags) })),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}
