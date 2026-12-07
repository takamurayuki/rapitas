/**
 * ContradictionResolution
 *
 * Resolves a single contradiction and lists unresolved ones. Detection lives in
 * contradiction.ts, which re-exports these for existing importers.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { appendEvent } from './timeline';
import type { ContradictionResolution } from './types';
import { SUPERVISOR_LESSON_SOURCE } from './supervisor-lesson-version';
import { notLearnedPreference } from '../assistant/preferences/preference-guard';

const log = createLogger('memory:contradiction');

/**
 * Resolve a detected contradiction.
 *
 * @param contradictionId - Contradiction record ID
 * @param resolution - Resolution strategy (keep_a, keep_b, merge, dismiss)
 */
export async function resolveContradiction(
  contradictionId: number,
  resolution: ContradictionResolution,
): Promise<void> {
  const contradiction = await prisma.knowledgeContradiction.findUnique({
    where: { id: contradictionId },
    include: { entryA: true, entryB: true },
  });

  if (!contradiction) {
    throw new Error(`Contradiction not found: ${contradictionId}`);
  }

  // No resolution may validate or discard a learned preference: the filter sits in
  // each write, so nothing can slip in between a read and the update.
  const discard = (id: number) =>
    prisma.knowledgeEntry.updateMany({
      where: { id, AND: [notLearnedPreference()] },
      data: { forgettingStage: 'archived', validationStatus: 'rejected' },
    });

  switch (resolution) {
    case 'keep_a':
      await discard(contradiction.entryBId);
      break;
    case 'keep_b':
      await discard(contradiction.entryAId);
      break;
    case 'merge':
    case 'dismiss':
      await prisma.knowledgeEntry.updateMany({
        where: {
          id: { in: [contradiction.entryAId, contradiction.entryBId] },
          NOT: { sourceType: SUPERVISOR_LESSON_SOURCE, validationStatus: 'rejected' },
          AND: [notLearnedPreference()],
        },
        data: { validationStatus: 'validated' },
      });
      break;
  }

  await prisma.knowledgeContradiction.update({
    where: { id: contradictionId },
    data: { resolution, resolvedAt: new Date() },
  });

  await appendEvent({
    eventType: 'contradiction_resolved',
    payload: { contradictionId, resolution },
  });

  log.info({ contradictionId, resolution }, 'Contradiction resolved');
}

/**
 * Retrieve unresolved contradictions.
 */
export async function getUnresolvedContradictions(limit = 20) {
  return prisma.knowledgeContradiction.findMany({
    where: { resolution: null },
    include: {
      entryA: {
        select: { id: true, title: true, content: true, category: true, confidence: true },
      },
      entryB: {
        select: { id: true, title: true, content: true, category: true, confidence: true },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}
