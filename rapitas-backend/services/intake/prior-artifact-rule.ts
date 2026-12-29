/**
 * prior-artifact-rule
 *
 * Spots a completion criterion that names only an earlier phase's artifact
 * (research.md, plan.md) as the place something is written, and rewrites it to
 * also accept verify.md (task 2183). Decided on the three file names alone —
 * no verb or particle is read. Pure. Not responsible for writing the rewrite
 * (`intake-criteria-check.ts`) or for advising the filer (`task-filing-issues.ts`).
 */
import { QUOTED } from '../assistant/criteria-rules';

// NOTE: Boundaries are lookarounds, not \b — \b treats "-" and "." as edges, so
// release-plan.md would match (task 2192). Before: not [\w.-]; after: not [\w-] and
// not ".<word>", so "plan.md。" / "plan.md." still match but plan.md.bak / plan.mdx do not.
const ARTIFACT_SOURCE = String.raw`(?<![\w.-])(research|plan|verify)\.md(?![\w-]|\.\w)`;
const VERIFY = 'verify.md';

interface ArtifactHit {
  name: 'research.md' | 'plan.md' | 'verify.md';
  index: number;
}

/** Boundary-checked artifact names in one text, with their positions. */
function findArtifacts(part: string): ArtifactHit[] {
  // A fresh RegExp per call avoids sharing lastIndex of a /g regex between callers.
  return [...part.matchAll(new RegExp(ARTIFACT_SOURCE, 'g'))].map((m) => ({
    name: m[0] as ArtifactHit['name'],
    index: m.index ?? 0,
  }));
}

/** The wording both the filing advice and the rewrite use. */
export const PRIOR_ARTIFACT_MESSAGE =
  '前の段階の成果物（research.md・plan.md）だけを置き場所に指定すると、実装後に確かめられる条件になりません。';

/** Text outside 「」 / 『』, whose quotes are examples and not demands. */
function unquotedParts(text: string): string[] {
  return text.split(QUOTED).filter((_, i) => i % 2 === 0);
}

/**
 * True when the criterion names research.md or plan.md outside quotes and
 * does not name verify.md anywhere.
 *
 * @param text - One criterion / 受け入れ条件1件
 * @returns Whether prior_artifact applies / prior_artifact に当たるか
 */
export function namesPriorArtifactOnly(text: string): boolean {
  const hits = unquotedParts(text).flatMap(findArtifacts);
  // verify.md is looked for anywhere, quoted or not, as before — but with boundaries.
  if (text.split(QUOTED).some((part) => findArtifacts(part).some((h) => h.name === VERIFY))) {
    return false;
  }
  return hits.some((h) => h.name !== VERIFY);
}

/**
 * The artifact name the rewrite is built around: the last one named outside
 * quotes, so the insertion happens once.
 *
 * @param text - One criterion / 受け入れ条件1件
 * @returns The name, or null when the rule does not apply / 成果物名
 */
export function lastPriorArtifactName(text: string): 'research.md' | 'plan.md' | null {
  if (!namesPriorArtifactOnly(text)) return null;
  const hits = unquotedParts(text)
    .flatMap(findArtifacts)
    .filter((h) => h.name !== VERIFY);
  return (hits[hits.length - 1]?.name as 'research.md' | 'plan.md' | undefined) ?? null;
}

/**
 * The advice for a criterion the rule applies to, or null.
 *
 * @param text - One criterion / 受け入れ条件1件
 * @returns The rewrite suggestion / 書き直しの案
 */
export function priorArtifactSuggestion(text: string): string | null {
  const name = lastPriorArtifactName(text);
  return name ? `「${name} か ${VERIFY} に」と書いてください。` : null;
}

/**
 * Insert 「か verify.md」 after the last prior artifact named outside quotes.
 * Idempotent: once verify.md is named the rule no longer applies.
 *
 * @param text - One criterion / 受け入れ条件1件
 * @returns The rewritten criterion, or the same text / 書き換えた条件
 */
export function rewritePriorArtifact(text: string): string {
  if (!lastPriorArtifactName(text)) return text;
  const parts = text.split(QUOTED);
  // The last unquoted part holding a real artifact name; odd parts are quoted examples.
  let target = -1;
  let hit: ArtifactHit | undefined;
  for (let i = 0; i < parts.length; i += 2) {
    const last = findArtifacts(parts[i]!)
      .filter((h) => h.name !== VERIFY)
      .pop();
    if (last) {
      target = i;
      hit = last;
    }
  }
  const part = parts[target]!;
  const at = hit!.index + hit!.name.length;
  parts[target] = `${part.slice(0, at)} か ${VERIFY}${part.slice(at)}`;
  return parts.join('');
}
