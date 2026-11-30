/**
 * review-viewpoints/viewpoint-classify
 *
 * Gives one finding one viewpoint type (task 1586): fixed cues first, then the
 * existing diff-review sub categories, then merging into a learned type. Pure;
 * builds on bounce-reason-classifier rather than a second classification.
 */
import {
  bouncePatternId,
  classifyBounceReason,
  type BounceKind,
} from '../bounce-reason-classifier';
import { classifyDiffReviewReason } from '../diff-review-reason-classifier';
import { LEARNED_PREFIX, VIEWPOINT_TYPES } from './viewpoint-catalog';

/** Which gate produced the finding. */
export type ViewpointOrigin = 'verify' | 'diff_review' | 'requirement';

/** First finding of an existing learned type. */
export interface LearnedSeed {
  typeId: string;
  text: string;
}

const PATH_RE =
  /[\w.@-]*(?:[\\/][\w.@-]+)+(?::\d+)*|[\w.@-]+\.(?:tsx?|jsx?|cjs|mjs|json|md|rs|dart|prisma|ya?ml)(?::\d+)*/g;
const MIN_FEATURES = 4;
const MIN_SIMILARITY = 0.5;

/**
 * Wording features of a finding: kanji and katakana bigrams plus identifiers.
 * Hiragana is ignored, so particles and endings do not matter.
 *
 * @param text - Finding text / 指摘文
 * @returns Feature set / 特徴の集合
 */
export function viewpointFeatures(text: string): Set<string> {
  const bare = text.replace(PATH_RE, ' ');
  const out = new Set<string>();
  for (const m of bare.matchAll(/\p{Script=Han}+|[\p{Script=Katakana}ー]+/gu)) {
    const run = [...m[0]];
    if (run.length === 1) out.add(run[0]!);
    for (let i = 0; i + 1 < run.length; i++) out.add(run[i]! + run[i + 1]!);
  }
  for (const m of bare.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) out.add(m[0].toLowerCase());
  return out;
}

/**
 * Dice similarity of two findings; 0 when either has too few features to judge.
 *
 * @param a - Finding text / 指摘文
 * @param b - Finding text / 指摘文
 * @returns 0 to 1 / 類似度
 */
export function viewpointSimilarity(a: string, b: string): number {
  const x = viewpointFeatures(a);
  const y = viewpointFeatures(b);
  if (x.size < MIN_FEATURES || y.size < MIN_FEATURES) return 0;
  let shared = 0;
  for (const f of x) if (y.has(f)) shared++;
  return (2 * shared) / (x.size + y.size);
}

/** The finding without its criterion label and severity tag. */
function stripLabels(text: string): string {
  return text.replace(/受入基準\s*\d+\s*[:：]?/g, '').replace(/\[(blocker|major|minor)\]/gi, '');
}

function learnedType(text: string, seeds: readonly LearnedSeed[]): string {
  let best: { typeId: string; score: number } | null = null;
  for (const seed of seeds) {
    const score = viewpointSimilarity(text, seed.text);
    if (score < MIN_SIMILARITY) continue;
    if (!best || score > best.score || (score === best.score && seed.typeId < best.typeId)) {
      best = { typeId: seed.typeId, score };
    }
  }
  return best?.typeId ?? `${LEARNED_PREFIX}${bouncePatternId(text)}`;
}

/**
 * Classify one finding.
 *
 * @param finding - Text and the gate it came from / 指摘文と由来
 * @param seeds - First findings of the existing learned types / 学習型の最初の指摘
 * @returns Type and bounce kind, or null when it is not an implementation viewpoint / 型（記録しないなら null）
 */
export function classifyViewpoint(
  finding: { text: string; origin: ViewpointOrigin },
  seeds: readonly LearnedSeed[],
): { typeId: string; bounceKind: BounceKind } | null {
  const text = finding.text.trim();
  if (!text) return null;
  const bounceKind = classifyBounceReason(text);
  const fixed = VIEWPOINT_TYPES.find((t) => t.cue?.test(text));
  if (fixed) return { typeId: fixed.id, bounceKind };
  if (finding.origin === 'diff_review') {
    const sub = classifyDiffReviewReason(stripLabels(text));
    if (sub !== 'unclassified') return { typeId: sub, bounceKind };
  }
  // Only verification rejections are filtered: a diff-review finding naming
  // "ネットワーク" is still about the code.
  if (
    finding.origin === 'verify' &&
    (bounceKind === 'environment' || bounceKind === 'verify_contradiction')
  ) {
    return null;
  }
  return { typeId: learnedType(text, seeds), bounceKind };
}
