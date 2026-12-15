/**
 * Knowledge Validation
 *
 * Stage 1: Heuristic (hash duplicate detection, cosine similarity)
 * Stage 2: LLM (consistency judgment)
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { sendAIMessage } from '../../utils/ai-client';
import { vectorSearch } from './rag/search';
import {
  activeLessonVersion,
  isCurrentLesson,
  SUPERVISOR_LESSON_SOURCE,
  type LessonVersion,
} from './supervisor-lesson-version';
import {
  isLearnedPreference,
  notLearnedPreference,
} from '../assistant/preferences/preference-guard';

const log = createLogger('memory:validation');

/**
 * Validate a knowledge entry against duplicates and conflicts.
 */
export async function validateEntry(
  entryId: number,
  expected?: LessonVersion,
): Promise<{
  status: 'validated' | 'rejected' | 'conflict' | 'skipped';
  reason: string;
  duplicateOf?: number;
}> {
  const entry = await prisma.knowledgeEntry.findUnique({
    where: { id: entryId },
  });

  if (!entry) {
    // Deletion raced ahead of the queued validate task — this is not
    // retryable (every retry hits the same missing row), so we skip
    // instead of throwing to avoid a deterministic dead_letter.
    log.warn({ entryId }, 'validateEntry: 対象のKnowledgeEntryが見つからずスキップ');
    return {
      status: 'skipped',
      reason: '対象のKnowledgeEntryが見つかりません（削除された可能性があります）',
    };
  }

  // Only the user validates a learned preference; writing here would also
  // overwrite the confirmation marker.
  if (isLearnedPreference(entry)) {
    return { status: 'skipped', reason: '利用者の確認を待つ好みは自動検証しない' };
  }

  const lesson = entry.sourceType === SUPERVISOR_LESSON_SOURCE;
  const stale = { status: 'skipped', reason: '教訓が取り消されたか更新されました' } as const;
  if ((expected && !lesson) || (lesson && !isCurrentLesson(entry, expected))) return stale;
  const save = async (
    validationStatus: 'validated' | 'rejected' | 'conflict',
    validationMethod: string,
  ) => {
    const data = { validationStatus, validationMethod, validatedAt: new Date() };
    if (!lesson) {
      await prisma.knowledgeEntry.update({ where: { id: entryId }, data });
      return true;
    }
    const result = await prisma.knowledgeEntry.updateMany({
      where: activeLessonVersion(entryId, entry),
      data,
    });
    return result.count === 1;
  };

  // Stage 1: Heuristic - exact duplicate detection by contentHash
  const duplicateByHash = await prisma.knowledgeEntry.findFirst({
    where: {
      contentHash: entry.contentHash,
      id: { not: entryId },
    },
  });

  if (duplicateByHash) {
    if (!(await save('rejected', 'hash_duplicate'))) return stale;
    log.info({ entryId, duplicateOf: duplicateByHash.id }, 'Entry rejected: hash duplicate');
    return {
      status: 'rejected',
      reason: '完全な重複エントリが存在します',
      duplicateOf: duplicateByHash.id,
    };
  }

  // Stage 1: Cosine similarity duplicate check
  try {
    const searchResults = await vectorSearch({
      query: entry.content,
      limit: 5,
      minSimilarity: 0.7,
    });

    // Exclude self
    const similarEntries = searchResults.filter((r) => r.knowledgeEntryId !== entryId);

    if (similarEntries.length > 0) {
      const topMatch = similarEntries[0];

      if (topMatch.similarity > 0.92) {
        // Very high similarity: reject as duplicate
        if (!(await save('rejected', 'vector_duplicate'))) return stale;
        log.info(
          { entryId, duplicateOf: topMatch.knowledgeEntryId, similarity: topMatch.similarity },
          'Entry rejected: vector duplicate',
        );
        return {
          status: 'rejected',
          reason: `類似度${(topMatch.similarity * 100).toFixed(1)}%の重複エントリが存在します`,
          duplicateOf: topMatch.knowledgeEntryId,
        };
      }

      // Stage 2: For similarity 0.7-0.92, use LLM for consistency check
      const similarEntry = await prisma.knowledgeEntry.findUnique({
        where: { id: topMatch.knowledgeEntryId },
      });

      if (similarEntry) {
        try {
          const response = await sendAIMessage({
            provider: 'ollama',
            messages: [
              {
                role: 'user',
                content: `以下の2つの知識エントリが整合しているか判定してください。

エントリA:
タイトル: ${entry.title}
内容: ${entry.content}

エントリB:
タイトル: ${similarEntry.title}
内容: ${similarEntry.content}

以下のいずれかで回答してください:
- CONSISTENT: 整合している（両方とも正しい、補完関係）
- DUPLICATE: 実質的に同じ内容
- CONFLICT: 矛盾している

判定: [CONSISTENT/DUPLICATE/CONFLICT]
理由: [簡潔な理由]`,
              },
            ],
            maxTokens: 256,
          });

          const responseText = response.content;

          if (responseText.includes('DUPLICATE')) {
            if (!(await save('rejected', 'llm_duplicate'))) return stale;
            return {
              status: 'rejected',
              reason: 'LLM判定: 実質的な重複',
              duplicateOf: topMatch.knowledgeEntryId,
            };
          }

          if (responseText.includes('CONFLICT')) {
            if (!(await save('conflict', 'llm_conflict'))) return stale;
            return { status: 'conflict', reason: 'LLM判定: 既存エントリと矛盾' };
          }
        } catch (error) {
          log.warn({ err: error, entryId }, 'LLM validation failed, accepting entry');
        }
      }
    }
  } catch (error) {
    // Skip if vector search is unavailable
    log.debug({ err: error, entryId }, 'Vector search unavailable for validation');
  }

  // Validation passed
  if (!(await save('validated', 'auto'))) return stale;

  log.debug({ entryId }, 'Entry validated');
  return { status: 'validated', reason: '検証通過' };
}

/**
 * Retroactively validate the oldest 'pending' entries.
 *
 * Entries ARE validated at write time, but three paths return them to
 * 'pending' with nothing scheduled to ever re-validate: entries created before
 * the validate-on-write pipeline existed, reconsolidated entries
 * (reconsolidation.ts resets validationStatus after a content rewrite), and
 * orphaned conflicts reverted by the conflict sweep. Without this sweep the
 * pending share of the KB only grows — at audit time 56% of entries sat
 * unvalidated, so recall could never trust-boost them.
 *
 * validateEntry always terminates a pending status (validated / rejected /
 * conflict / skipped — LLM or vector failure falls through to 'validated',
 * a deleted target falls through to 'skipped'), so a plain oldest-first
 * fetch drains the backlog without a cursor; entries that throw for other
 * reasons are retried on a later sweep.
 *
 * @param limit - Max entries to validate in this sweep; defaults to
 *   RAPITAS_KB_PENDING_SWEEP_BUDGET or 100. / 1回の検証上限
 * @returns Outcome counts for the sweep. / 検証結果の内訳
 */
export async function revalidatePendingBacklog(limit?: number): Promise<{
  examined: number;
  validated: number;
  rejected: number;
  conflict: number;
  skipped: number;
  failed: number;
}> {
  const rawBudget = Number(process.env.RAPITAS_KB_PENDING_SWEEP_BUDGET);
  const budget =
    limit ?? (Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : 100);

  const entries = await prisma.knowledgeEntry.findMany({
    // Archived knowledge is excluded — it is already out of recall, so
    // validating it spends LLM budget on entries no prompt will ever see.
    // Unconfirmed preferences stay pending for good and would fill every budget.
    where: {
      validationStatus: 'pending',
      forgettingStage: { not: 'archived' },
      AND: [notLearnedPreference()],
    },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: budget,
  });

  const counts = {
    examined: entries.length,
    validated: 0,
    rejected: 0,
    conflict: 0,
    skipped: 0,
    failed: 0,
  };

  for (const e of entries) {
    try {
      const result = await validateEntry(e.id);
      counts[result.status]++;
    } catch (error) {
      counts.failed++;
      log.warn({ err: error, entryId: e.id }, 'Pending-backlog validation failed for entry');
    }
  }

  if (counts.examined > 0) {
    log.info(counts, 'Pending-backlog validation sweep finished');
  }
  return counts;
}
