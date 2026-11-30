/**
 * similar-merge
 *
 * Nightly merge of semantically close active knowledge: one LLM summary per
 * cluster becomes a new entry carrying `src:<id>` provenance, and the
 * originals are archived + rejected with a `merged_into:<newId>` pointer so
 * recall drops them and reinforcement cannot revive them. Also puts back
 * originals revived by another path and re-queues merged entries still
 * without a vector. Never deletes an entry.
 */
import { createLogger } from '../../../config/logger';
import { createContentHash } from '../utils';
import { findMergeClusters } from './similar-merge-cluster';
import { MERGED_INTO_PREFIX, SLEEP_MERGE_SOURCE_PREFIX, SLEEP_SOURCE_TYPES } from './sleep-config';
import type { RunSleepTx, SleepDb } from './sleep-db';
import { TIMED_OUT, beforeDeadline, defaultMergeDeps, type MergeDeps } from './similar-merge-deps';

const log = createLogger('memory:sleep:merge');

const DAY_MS = 86_400_000;
const REEMBED_WINDOW_DAYS = 7;
const MERGEABLE_STATUSES = ['pending', 'validated'];

export type { MergeDeps, MergeSource } from './similar-merge-deps';

/** Result of one stage run. */
export interface SimilarMergeResult {
  clusters: number;
  merged: number;
  skippedLlm: number;
  aborted: number;
  restored: number;
  reembedded: number;
  timedOut: boolean;
}

class MergeAborted extends Error {}

/**
 * Put back merged originals that another path revived, drop their leftover
 * vectors, and re-queue recent merged entries that still have no vector.
 */
async function patrol(
  db: SleepDb,
  now: Date,
  deps: MergeDeps,
): Promise<{ restored: number; reembedded: number }> {
  const merged = await db.knowledgeEntry.findMany({
    where: { validationMethod: { startsWith: MERGED_INTO_PREFIX } },
    select: { id: true, forgettingStage: true, validationStatus: true },
  });
  const revived = merged.filter(
    (e) => e.forgettingStage !== 'archived' || e.validationStatus !== 'rejected',
  );
  for (const e of revived) {
    await db.knowledgeEntry.update({
      where: { id: e.id },
      data: { forgettingStage: 'archived', validationStatus: 'rejected' },
    });
  }
  const leftovers = deps.loadEmbeddings(merged.map((e) => e.id));
  for (const id of leftovers.keys()) deps.deleteEmbedding(id);

  const recent = await db.knowledgeEntry.findMany({
    where: {
      sourceId: { startsWith: SLEEP_MERGE_SOURCE_PREFIX },
      createdAt: { gte: new Date(now.getTime() - REEMBED_WINDOW_DAYS * DAY_MS) },
      // A merged entry merged away again later must stay out of recall (F2).
      forgettingStage: { in: ['active', 'dormant'] },
      validationStatus: { not: 'rejected' },
    },
    select: { id: true, title: true, content: true },
  });
  const embedded = deps.loadEmbeddings(recent.map((e) => e.id));
  const missing = recent.filter((e) => !embedded.has(e.id));
  for (const e of missing) await deps.enqueueEmbed(e);
  if (revived.length > 0) deps.invalidateLexical();
  return { restored: revived.length, reembedded: missing.length };
}

/**
 * Merge clusters of semantically close active entries.
 *
 * @param p.db - DB (reads). / DB
 * @param p.runTx - Transaction runner (merge writes). / トランザクション
 * @param p.now - Reference time. / 基準時刻
 * @param p.deadline - Epoch ms to stop at. / 締め切り
 * @param p.maxClusters - Clusters per night. / 1晩の束の上限
 * @param p.minSimilarity - Cosine floor. / 類似度の下限
 * @param p.deps - Side effects (defaults to the real services). / 依存
 * @returns Counts. / 件数
 */
export async function runSimilarMerge(p: {
  db: SleepDb;
  runTx: RunSleepTx;
  now: Date;
  deadline: number;
  maxClusters: number;
  minSimilarity: number;
  deps?: MergeDeps;
}): Promise<SimilarMergeResult> {
  const deps = p.deps ?? (await defaultMergeDeps());
  const { restored, reembedded } = await patrol(p.db, p.now, deps);
  const res: SimilarMergeResult = {
    clusters: 0,
    merged: 0,
    skippedLlm: 0,
    aborted: 0,
    restored,
    reembedded,
    timedOut: false,
  };

  const candidates = await p.db.knowledgeEntry.findMany({
    where: {
      forgettingStage: 'active',
      sourceType: { in: [...SLEEP_SOURCE_TYPES] },
      validationStatus: { in: MERGEABLE_STATUSES },
      OR: [{ pinnedUntil: null }, { pinnedUntil: { lte: p.now } }],
    },
    select: {
      id: true,
      workspaceId: true,
      themeId: true,
      title: true,
      content: true,
      category: true,
      confidence: true,
    },
    orderBy: { id: 'asc' },
  });
  // NOTE: an entry in an unresolved contradiction is rewritten by the 5 AM
  // drain, which could flip a merged original out of 'rejected'.
  const open = await p.db.knowledgeContradiction.findMany({
    where: { resolution: null },
    select: { entryAId: true, entryBId: true },
  });
  const contested = new Set(open.flatMap((c) => [c.entryAId, c.entryBId]));
  const eligible = candidates.filter((c) => !contested.has(c.id));
  const vectors = deps.loadEmbeddings(eligible.map((c) => c.id));
  const clusters = await findMergeClusters(
    eligible,
    vectors,
    p.minSimilarity,
    p.maxClusters,
    p.deadline,
  );
  if (Date.now() >= p.deadline) res.timedOut = true;
  res.clusters = clusters.length;
  const byId = new Map(eligible.map((c) => [c.id, c]));

  for (const ids of clusters) {
    if (Date.now() >= p.deadline) {
      res.timedOut = true;
      break;
    }
    const members = ids.map((id) => byId.get(id)).filter((m) => m !== undefined);
    let summary: { title: string; content: string } | null = null;
    try {
      const raced = await beforeDeadline(deps.summarize(members), p.deadline);
      if (raced === TIMED_OUT) {
        res.timedOut = true;
        break;
      }
      summary = raced;
    } catch (err) {
      log.warn({ err, ids }, 'Merge summary failed — cluster skipped');
    }
    if (!summary?.title.trim() || !summary.content.trim()) {
      res.skippedLlm++;
      continue;
    }
    const sorted = [...ids].sort((a, b) => a - b);
    const seed = members[0];
    const text = { title: summary.title.trim(), content: summary.content.trim() };
    try {
      const createdId = await p.runTx(async (tx) => {
        const created = await tx.knowledgeEntry.create({
          data: {
            workspaceId: seed.workspaceId,
            themeId: seed.themeId,
            sourceType: 'consolidated',
            sourceId: `${SLEEP_MERGE_SOURCE_PREFIX}${sorted.join(',')}`,
            title: text.title,
            content: text.content,
            contentHash: createContentHash(text.content),
            category: seed.category,
            tags: JSON.stringify(['merged', ...sorted.map((id) => `src:${id}`)]),
            confidence: members.reduce((s, m) => s + m.confidence, 0) / members.length,
            validationStatus: 'pending',
            validationMethod: 'sleep_merge',
          },
          select: { id: true },
        });
        const moved = await tx.knowledgeEntry.updateMany({
          where: {
            id: { in: ids },
            forgettingStage: 'active',
            validationStatus: { in: MERGEABLE_STATUSES },
          },
          data: {
            forgettingStage: 'archived',
            validationStatus: 'rejected',
            validationMethod: `${MERGED_INTO_PREFIX}${created.id}`,
            validatedAt: p.now,
          },
        });
        // Something retired or changed an original during the LLM call: roll back.
        if (moved.count !== ids.length)
          throw new MergeAborted(`moved ${moved.count}/${ids.length}`);
        return created.id;
      });
      res.merged++;
      try {
        for (const id of ids) deps.deleteEmbedding(id);
        await deps.enqueueEmbed({ id: createdId, ...text });
        deps.invalidateLexical();
      } catch (err) {
        // The merge is committed; the next night's patrol re-queues and cleans up.
        log.warn({ err, createdId }, 'Post-merge vector upkeep failed — left to the patrol');
      }
    } catch (err) {
      if (!(err instanceof MergeAborted)) throw err;
      res.aborted++;
      log.warn({ ids, reason: err.message }, 'Merge aborted — originals changed meanwhile');
    }
  }
  log.info(res, 'Similar-entry merge finished');
  return res;
}
