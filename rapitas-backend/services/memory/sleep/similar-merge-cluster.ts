/**
 * similar-merge-cluster
 *
 * Finds star-shaped clusters of semantically close knowledge entries for the
 * nightly merge: per (workspace, theme, embedding model), the lowest unused id
 * is a seed and gathers its closest neighbours above a similarity floor.
 * Deterministic, and never crosses a workspace, theme or model. Pure.
 */
import { cosineSimilarity } from '../utils';
import { yieldToLoop } from './sleep-config';

/** A candidate as the clusterer needs it. */
export interface ClusterCandidate {
  id: number;
  workspaceId: number | null;
  themeId: number | null;
}

/** Most entries one merge folds together (seed included). */
export const MAX_CLUSTER_SIZE = 5;

/**
 * Group candidates into merge clusters, seeds in ascending id order.
 *
 * @param candidates - Eligible entries. / 対象の知識
 * @param vectors - entryId → embedding and model. / 埋め込み
 * @param minSimilarity - Cosine floor to join a seed. / 類似度の下限
 * @param maxClusters - Stop after this many clusters. / 束の上限
 * @param deadline - Epoch ms after which no new seed is examined. / 締め切り
 * @returns Clusters of ids (seed first, then by similarity). / 束（ID の列）
 */
export async function findMergeClusters(
  candidates: ClusterCandidate[],
  vectors: Map<number, { embedding: number[]; model: string }>,
  minSimilarity: number,
  maxClusters: number,
  deadline: number = Number.POSITIVE_INFINITY,
): Promise<number[][]> {
  const groups = new Map<string, ClusterCandidate[]>();
  for (const c of candidates) {
    const v = vectors.get(c.id);
    if (!v) continue;
    const key = `${c.workspaceId ?? '-'}|${c.themeId ?? '-'}|${v.model}`;
    const list = groups.get(key) ?? [];
    list.push(c);
    groups.set(key, list);
  }
  const clusters: number[][] = [];
  const keys = [...groups.keys()].sort();
  let steps = 0;
  for (const key of keys) {
    const members = (groups.get(key) ?? []).sort((a, b) => a.id - b.id);
    const used = new Set<number>();
    for (const seed of members) {
      if (clusters.length >= maxClusters || Date.now() >= deadline) return clusters;
      if (used.has(seed.id)) continue;
      if (++steps % 20 === 0) await yieldToLoop();
      const seedVec = vectors.get(seed.id)?.embedding ?? [];
      const near: Array<{ id: number; sim: number }> = [];
      for (const other of members) {
        if (other.id === seed.id || used.has(other.id)) continue;
        const vec = vectors.get(other.id)?.embedding ?? [];
        if (vec.length !== seedVec.length) continue;
        const sim = cosineSimilarity(seedVec, vec);
        if (sim >= minSimilarity) near.push({ id: other.id, sim });
      }
      if (near.length === 0) continue;
      near.sort((a, b) => b.sim - a.sim || a.id - b.id);
      const ids = [seed.id, ...near.slice(0, MAX_CLUSTER_SIZE - 1).map((n) => n.id)];
      for (const id of ids) used.add(id);
      clusters.push(ids);
    }
  }
  return clusters;
}
