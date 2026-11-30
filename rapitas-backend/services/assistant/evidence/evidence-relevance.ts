/**
 * evidence-relevance
 *
 * Relevance of one evidence item as a weighted sum of normalized channel
 * scores (operator decision D1-6), the floor, the per-source caps and the
 * deterministic order. Pure functions only.
 * NOT responsible for fetching items or rendering them.
 */
import type { EvidenceItem, EvidenceUnit, RelevanceParts } from './evidence-types';

/** Weights of the normalized vector / lexical / structural components. */
export const RELEVANCE_WEIGHTS = { vector: 0.6, lexical: 0.3, facet: 0.1 } as const;

/** Items below this relevance are never used. */
export const RELEVANCE_FLOOR = 0.2;

/** Max units per source for one decision (a conflict group counts as one). */
export const EVIDENCE_LIMITS = { knowledge: 5, decision: 5, task: 3, episode: 2 } as const;

// NOTE: same floors as recall-config.ts (vector 0.55, lexical 0.15) so a
// channel's own floor maps to 0 and a perfect match to 1.
const VECTOR_FLOOR = 0.55;
const LEXICAL_FLOOR = 0.15;
/** Facet types matched for a full structural score. */
const FACET_FULL = 3;
/** Float guard so a computed 0.2 is not rejected as 0.19999999. */
const EPS = 1e-9;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * Normalize a cosine similarity to 0..1 above the vector floor.
 *
 * @param similarity - Cosine similarity (0 when lexical-only). / 類似度
 * @returns vecRel. / ベクトル成分
 */
export function normalizeVector(similarity: number): number {
  return clamp01((similarity - VECTOR_FLOOR) / (1 - VECTOR_FLOOR));
}

/**
 * Normalize a lexical coverage score to 0..1 above the lexical floor.
 *
 * @param score - Coverage 0..1, or null when not a lexical hit. / 語の一致
 * @returns lexRel. / 語の成分
 */
export function normalizeLexical(score: number | null): number {
  return score == null ? 0 : clamp01((score - LEXICAL_FLOOR) / (1 - LEXICAL_FLOOR));
}

/**
 * Structural component from the number of matched facet types.
 *
 * @param matchedFacetTypes - Distinct facet types that matched. / 一致した索引の種類数
 * @returns facetRel. / 構造の成分
 */
export function normalizeFacet(matchedFacetTypes: number): number {
  return Math.min(1, Math.max(0, matchedFacetTypes) / FACET_FULL);
}

/**
 * Relevance of a knowledge hit: 0.6·vecRel + 0.3·lexRel + 0.1·facetRel.
 *
 * @param input - Channel scores and matched facet types. / 各経路の値
 * @returns Relevance and its parts. / 関連度と内訳
 */
export function knowledgeRelevance(input: {
  similarity: number;
  lexicalScore: number | null;
  matchedFacetTypes: number;
}): RelevanceParts {
  const vecRel = normalizeVector(input.similarity);
  const lexRel = normalizeLexical(input.lexicalScore);
  const facetRel = normalizeFacet(input.matchedFacetTypes);
  const w = RELEVANCE_WEIGHTS;
  return {
    relevance: w.vector * vecRel + w.lexical * lexRel + w.facet * facetRel,
    vecRel,
    lexRel,
    facetRel,
  };
}

/**
 * Relevance for sources without vectors: the remaining weights re-normalized
 * to sum to 1 (0.75·lexRel + 0.25·facetRel), so they are not penalized.
 *
 * @param input - Lexical score and matched facet types. / 語の一致と一致数
 * @returns Relevance and its parts. / 関連度と内訳
 */
export function nonVectorRelevance(input: {
  lexicalScore: number | null;
  matchedFacetTypes: number;
}): RelevanceParts {
  const lexRel = normalizeLexical(input.lexicalScore);
  const facetRel = normalizeFacet(input.matchedFacetTypes);
  const w = RELEVANCE_WEIGHTS;
  const sum = w.lexical + w.facet;
  return {
    relevance: (w.lexical / sum) * lexRel + (w.facet / sum) * facetRel,
    vecRel: 0,
    lexRel,
    facetRel,
  };
}

/**
 * Relevance of a unit (a conflict group counts as its best member).
 *
 * @param u - Unit. / 単位
 * @returns Relevance. / 関連度
 */
export function unitRelevance(u: EvidenceUnit): number {
  return u.kind === 'single'
    ? u.item.relevance
    : Math.max(...u.group.members.map((m) => m.relevance));
}

function unitAt(u: EvidenceUnit): number {
  const comparedAt = (item: EvidenceItem) => (item.comparedAt ?? item.at).getTime();
  return u.kind === 'single' ? comparedAt(u.item) : Math.max(...u.group.members.map(comparedAt));
}

function unitId(u: EvidenceUnit): number {
  return u.kind === 'single' ? u.item.id : Math.min(...u.group.members.map((m) => m.id));
}

/**
 * Deterministic order: relevance desc, then newer date, then smaller id.
 *
 * @param a - Unit. / 単位
 * @param b - Unit. / 単位
 * @returns Comparator result. / 比較結果
 */
export function compareUnits(a: EvidenceUnit, b: EvidenceUnit): number {
  return unitRelevance(b) - unitRelevance(a) || unitAt(b) - unitAt(a) || unitId(a) - unitId(b);
}

/**
 * Drop units below the floor, order them and keep at most `limit`.
 *
 * @param units - Candidate units of one source. / 候補
 * @param limit - Cap for that source. / 上限
 * @returns Kept units and how many were dropped by floor / cap. / 採用と除外件数
 */
export function selectUnits(
  units: EvidenceUnit[],
  limit: number,
): { kept: EvidenceUnit[]; belowFloor: number; droppedByLimit: number } {
  const passing = units.filter((u) => unitRelevance(u) + EPS >= RELEVANCE_FLOOR);
  const sorted = [...passing].sort(compareUnits);
  const kept = sorted.slice(0, Math.max(0, limit));
  return {
    kept,
    belowFloor: units.length - passing.length,
    droppedByLimit: sorted.length - kept.length,
  };
}
