/**
 * Contradiction Detection & Resolution
 *
 * Detects contradictions between new/updated entries and similar existing entries,
 * and provides resolution options.
 */
import { AI_CALLER } from '../../utils/ai-client/ai-call-log';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { sendAIMessage } from '../../utils/ai-client';
import { vectorSearch } from './rag/search';
import { isNearDuplicatePair } from './text-similarity';
import { appendEvent } from './timeline';
import {
  buildContradictionPrompt,
  deniesContradiction,
  extractField,
  hasUsableClaims,
  parseContradictionClaims,
} from './contradiction-verdict';
import { withCurrentLessonPair } from './contradiction-lesson-write';
import {
  isCurrentLesson,
  SUPERVISOR_LESSON_SOURCE,
  type LessonVersion,
} from './supervisor-lesson-version';
import { isLearnedPreference } from '../assistant/preferences/preference-guard';

export { parseContradictionClaims };
export { resolveContradiction, getUnresolvedContradictions } from './contradiction-resolution';

const log = createLogger('memory:contradiction');

/** Max open contradictions one entry may accumulate before we stop adding more. */
const MAX_OPEN_PER_ENTRY = (() => {
  const v = parseInt(process.env.RAPITAS_KB_MAX_OPEN_CONTRADICTIONS ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 3;
})();

/**
 * Confidence at/above which a structured contradiction auto-conflicts both
 * entries. Below it the row is kept for human review (`needsReview`) but the
 * entries stay usable — a low-confidence judgement (often "different point in
 * time / different subject") must not silently pull knowledge out of recall.
 */
const CONFIDENCE_CONFLICT_THRESHOLD = 0.7;

/**
 * Detect contradictions for a new or updated entry.
 *
 * @param entryId - Knowledge entry ID to check
 * @returns Number of contradictions detected
 */
export async function detectContradictions(
  entryId: number,
  expected?: LessonVersion,
): Promise<number> {
  const entry = await prisma.knowledgeEntry.findUnique({
    where: { id: entryId },
  });

  if (!entry || isLearnedPreference(entry)) return 0; // preferences are the user's to judge
  const lesson = entry.sourceType === SUPERVISOR_LESSON_SOURCE;
  if ((expected && !lesson) || (lesson && !isCurrentLesson(entry, expected))) return 0;

  let detectCount = 0;

  try {
    // Retrieve top-10 similar entries
    const searchResults = await vectorSearch({
      query: entry.content,
      limit: 10,
      minSimilarity: 0.6,
    });

    // Exclude self
    const candidates = searchResults.filter((r) => r.knowledgeEntryId !== entryId);

    // Cap: an entry buried under open contradictions gains nothing from more —
    // each additional pair repeats the same "this cluster disagrees" signal
    // while inflating the backlog the nightly drain must chew through.
    let openCount = await prisma.knowledgeContradiction.count({
      where: {
        resolution: null,
        OR: [{ entryAId: entryId }, { entryBId: entryId }],
      },
    });

    for (const candidate of candidates) {
      if (openCount >= MAX_OPEN_PER_ENTRY) {
        log.debug(
          { entryId, openCount },
          '[contradiction] Open-contradiction cap reached — skipping further pairs',
        );
        break;
      }

      const candidateEntry = await prisma.knowledgeEntry.findUnique({
        where: { id: candidate.knowledgeEntryId },
      });
      if (!candidateEntry || isLearnedPreference(candidateEntry)) continue;
      if (
        candidateEntry.sourceType === SUPERVISOR_LESSON_SOURCE &&
        !isCurrentLesson(candidateEntry)
      )
        continue;

      // Check for existing contradiction record
      const existing = await prisma.knowledgeContradiction.findFirst({
        where: {
          OR: [
            { entryAId: entryId, entryBId: candidate.knowledgeEntryId },
            { entryAId: candidate.knowledgeEntryId, entryBId: entryId },
          ],
        },
      });
      if (existing) {
        // A RESOLVED pair (resolution set) is a decided matter — never relitigate.
        if (existing.resolution != null) continue;
        // Unresolved pair: re-evaluate ONLY if either entry's content actually
        // changed since detection (hash mismatch). This lets a correction re-open
        // a stale judgement while a no-op save doesn't burn an LLM call. Map the
        // stored A/B hashes to the current pair by the recorded orientation.
        const currentHashA =
          existing.entryAId === entryId ? entry.contentHash : candidateEntry.contentHash;
        const currentHashB =
          existing.entryAId === entryId ? candidateEntry.contentHash : entry.contentHash;
        if (
          existing.contentHashAAtDetection === currentHashA &&
          existing.contentHashBAtDetection === currentHashB
        ) {
          continue; // genuinely unchanged since detection
        }
        // Content changed → drop the stale row and fall through to re-detect.
        const deleted = await withCurrentLessonPair(entry, candidateEntry, (db) =>
          db.knowledgeContradiction.delete({ where: { id: existing.id } }),
        );
        if (!deleted) continue;
      }

      // Near-duplicate pair = same lesson reworded — dedup it here instead of
      // asking the LLM, which reliably misreads paraphrase deltas as
      // "contradictions". Keep the outcome-proven side (decayScore, then age).
      if (isNearDuplicatePair(entry, candidateEntry)) {
        const keepCandidate =
          candidateEntry.decayScore > entry.decayScore ||
          (candidateEntry.decayScore === entry.decayScore && candidateEntry.id < entry.id);
        const loserId = keepCandidate ? entry.id : candidateEntry.id;
        const updated = await withCurrentLessonPair(entry, candidateEntry, (db) =>
          db.knowledgeEntry.update({
            where: { id: loserId },
            data: { validationStatus: 'rejected', forgettingStage: 'archived' },
          }),
        );
        if (!updated) continue;
        await appendEvent({
          eventType: 'knowledge_archived',
          payload: {
            entryId: loserId,
            keptEntryId: keepCandidate ? candidateEntry.id : entry.id,
            reason: 'near_duplicate_dedup',
          },
        });
        log.info(
          { entryId: loserId, keptEntryId: keepCandidate ? candidateEntry.id : entry.id },
          '[contradiction] Near-duplicate pair deduped instead of contradiction-flagged',
        );
        // The new entry lost the dedup — no point checking further candidates.
        if (loserId === entryId) break;
        continue;
      }

      // Determine contradiction via LLM
      try {
        const response = await sendAIMessage({
          caller: AI_CALLER.contradiction,
          provider: 'ollama',
          messages: [
            {
              role: 'user',
              content: buildContradictionPrompt(entry, candidateEntry),
            },
          ],
          maxTokens: 512,
        });

        const responseText = response.content;
        // "NO_CONTRADICTION" contains the substring "CONTRADICTION" — check the
        // negative form first, or a plain includes() misreads every negative
        // verdict as positive and the caller registers a row it shouldn't.
        if (responseText.includes('NO_CONTRADICTION')) {
          log.debug(
            { entryId, candidateId: candidate.knowledgeEntryId },
            '[contradiction] LLM judged NO_CONTRADICTION — skipping record',
          );
        } else if (responseText.includes('CONTRADICTION')) {
          // The verdict line can say CONTRADICTION while the explanation denies it.
          if (deniesContradiction(extractField(responseText, '説明'))) {
            log.debug(
              { entryId, candidateId: candidate.knowledgeEntryId },
              '[contradiction] Explanation denies the contradiction — skipping record',
            );
            continue;
          }

          const claims = parseContradictionClaims(responseText);

          // Insufficient structured evidence — heading-only claims, or an
          // unstructured / format-broken response (parse returned null). Defer to
          // the next detection instead of conflicting two entries on a hunch.
          if (!hasUsableClaims(claims)) {
            log.debug(
              { entryId, candidateId: candidate.knowledgeEntryId },
              '[contradiction] Verdict lacked a usable structured claim — deferring',
            );
            continue;
          }

          const typeMatch = responseText.match(/種類:\s*(factual|procedural|preference)/);
          const descMatch = responseText.match(/説明:\s*(.+)/);
          // High confidence + concrete claims on both sides → conflict both
          // entries (legacy behavior). Otherwise keep the row for human review
          // without pulling either entry out of recall.
          const highConfidence = claims.confidence >= CONFIDENCE_CONFLICT_THRESHOLD;
          const orNull = (s: string): string | null => (s ? s : null);

          const contradiction = await withCurrentLessonPair(entry, candidateEntry, async (db) => {
            const record = await db.knowledgeContradiction.create({
              data: {
                entryAId: entryId,
                entryBId: candidate.knowledgeEntryId,
                contradictionType: typeMatch?.[1] ?? 'factual',
                description: descMatch?.[1]?.trim() ?? claims.claimA,
                claimA: claims.claimA,
                claimB: claims.claimB,
                citationA: orNull(claims.citationA),
                citationB: orNull(claims.citationB),
                asOfA: orNull(claims.asOfA),
                asOfB: orNull(claims.asOfB),
                codeVersionA: orNull(claims.codeVersionA),
                codeVersionB: orNull(claims.codeVersionB),
                confidence: claims.confidence,
                needsReview: !highConfidence,
                // Snapshot both entries' content hashes so a later correction can be
                // detected (hash mismatch re-opens this unresolved pair).
                contentHashAAtDetection: entry.contentHash,
                contentHashBAtDetection: candidateEntry.contentHash,
              },
            });
            // 確信度が低い食い違いは記録し、採用状態は維持する。
            if (highConfidence) {
              await db.knowledgeEntry.updateMany({
                where: { id: { in: [entryId, candidate.knowledgeEntryId] } },
                data: { validationStatus: 'conflict' },
              });
            }
            return record;
          });
          if (!contradiction) continue;

          await appendEvent({
            eventType: 'contradiction_detected',
            payload: {
              contradictionId: contradiction.id,
              entryAId: entryId,
              entryBId: candidate.knowledgeEntryId,
              type: contradiction.contradictionType,
              confidence: claims.confidence,
              needsReview: !highConfidence,
            },
          });

          detectCount++;
          openCount++;
          log.info(
            {
              contradictionId: contradiction.id,
              entryAId: entryId,
              entryBId: candidate.knowledgeEntryId,
              confidence: claims.confidence,
              conflicted: highConfidence,
            },
            'Contradiction detected',
          );
        }
      } catch (error) {
        log.warn(
          { err: error, entryId, candidateId: candidate.knowledgeEntryId },
          'LLM contradiction check failed',
        );
      }
    }
  } catch (error) {
    log.debug({ err: error, entryId }, 'Vector search unavailable for contradiction detection');
  }

  return detectCount;
}
