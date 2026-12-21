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

const PRIOR_ARTIFACT = /research\.md|plan\.md/g;
const VERIFY = 'verify.md';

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
  if (text.includes(VERIFY)) return false;
  return unquotedParts(text).some((part) => new RegExp(PRIOR_ARTIFACT.source).test(part));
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
  let last: string | null = null;
  for (const part of unquotedParts(text)) {
    for (const m of part.matchAll(PRIOR_ARTIFACT)) last = m[0];
  }
  return last as 'research.md' | 'plan.md' | null;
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
  const name = lastPriorArtifactName(text);
  if (!name) return text;
  const parts = text.split(QUOTED);
  // The last unquoted part that holds the name; the odd parts are quoted examples.
  let target = -1;
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i]!.includes(name)) target = i;
  }
  const part = parts[target]!;
  const at = part.lastIndexOf(name) + name.length;
  parts[target] = `${part.slice(0, at)} か ${VERIFY}${part.slice(at)}`;
  return parts.join('');
}
