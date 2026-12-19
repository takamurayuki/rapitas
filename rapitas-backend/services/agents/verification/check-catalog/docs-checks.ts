/**
 * check-catalog/docs-checks
 *
 * The checks a documentation-only change carries instead of a test run
 * (task 1713): `docs-only` marks that every changed file is documentation,
 * `docs-no-named-tests` that the plan and criteria name no test, and
 * `docs-style` applies scripts/docs/check-docs-style.cjs to the changed docs.
 * Not responsible for deciding whether a claim is accepted (see
 * workflow/verify-claim.docs-only.ts).
 *
 * NOTE: The script lists docs with `git ls-files`, which never sees a brand-new
 * (untracked) doc — exactly what a research task writes. So the script's own
 * rules (styleViolations/allowMap) are applied to the changed files directly.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { isDocFile, isDocsOnlyChange } from '../docs-only-files';
import { scanNamedTests } from '../named-tests';

/** Repo-relative scripts of the two docs checks; one definition so absence is judged on the same path. */
export const STYLE_SCRIPT = 'scripts/docs/check-docs-style.cjs';
export const DRIFT_SCRIPT = 'scripts/docs/check-docs-drift.cjs';
const STYLE_IGNORE = 'scripts/docs/docs-style-ignore.json';
const EXEMPT_RE = /^docs\/archive\//;

interface StyleModule {
  styleViolations: (
    md: string,
    allowed?: Set<string>,
  ) => Array<{ rule: string; char: string; line: number }>;
  allowMap: (entries: unknown[]) => Map<string, Set<string>>;
}

const norm = (p: string) => p.replace(/\\/g, '/');

const notRun = (details: string): VerificationCheck => ({
  name: 'docs-style',
  ran: false,
  ok: true,
  errorCount: 0,
  details,
});

/**
 * The job's mark that the change is documentation only.
 *
 * @param allChanged - Every changed path / 全変更パス
 * @returns The mark, or null when any file is not documentation (or none changed) / 文書だけなら検査、それ以外は null
 */
export function docsOnlyCheck(allChanged: string[]): VerificationCheck | null {
  if (!isDocsOnlyChange(allChanged)) return null;
  return {
    name: 'docs-only',
    ran: true,
    ok: true,
    errorCount: 0,
    details: `docs-only: all ${allChanged.length} changed file(s) are documentation`,
  };
}

/**
 * Every test the plan and criteria mention, unsafe mentions included: a name
 * that cannot be resolved still forbids the exemption.
 *
 * NOTE: Without plan content the answer is "unknown", not "none", unless the
 * caller confirmed the plan is absent (task 1728). An empty string is an
 * existing plan row, so it stays "unknown" even then.
 *
 * @param planContent - Plan body, undefined when it could not be obtained / 計画本文
 * @param criteria - Acceptance criteria / 完了条件
 * @param planConfirmedAbsent - True only when no plan was confirmed to exist / 計画が無いと確認済み
 * @returns The mentions, or null when it cannot be told / 名指し。確かめられない場合は null
 */
export function namedTestMentions(
  planContent: string | null | undefined,
  criteria: readonly string[] | undefined,
  planConfirmedAbsent = false,
): readonly string[] | null {
  const absent = planConfirmedAbsent && (planContent === null || planContent === undefined);
  if (!planContent && !absent) return null;
  const { names, rejected } = scanNamedTests([planContent, ...(criteria ?? [])]);
  return [...names, ...rejected];
}

/**
 * The job's proof that a documentation-only change names no test.
 *
 * @param allChanged - Every changed path / 全変更パス
 * @param namedTests - From namedTestMentions; null when unknown / 名指し
 * @returns The proof, or null unless docs-only AND known to name none / 証拠、該当しなければ null
 */
export function docsNoNamedTestsCheck(
  allChanged: string[],
  namedTests: readonly string[] | null,
): VerificationCheck | null {
  if (!isDocsOnlyChange(allChanged) || namedTests === null || namedTests.length > 0) return null;
  return {
    name: 'docs-no-named-tests',
    ran: true,
    ok: true,
    errorCount: 0,
    details: 'docs-no-named-tests: the plan and acceptance criteria name no test',
  };
}

/**
 * Every docs check for one job; empty unless the change is documentation only.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path / 全変更パス
 * @param namedTests - From namedTestMentions; null when unknown / 名指し
 * @returns The checks in report order / 検査結果
 */
export async function docsOnlyChecks(
  workdir: string,
  allChanged: string[],
  namedTests: readonly string[] | null,
): Promise<VerificationCheck[]> {
  const mark = docsOnlyCheck(allChanged);
  if (!mark) return [];
  const proof = docsNoNamedTestsCheck(allChanged, namedTests);
  return [mark, ...(proof ? [proof] : []), await docsStyleCheck(workdir, allChanged)];
}

/**
 * The changed Markdown CI's style step would read: `*.md` only (CI lists
 * `git ls-files '*.md'`, case-sensitive) and never docs/archive/.
 *
 * @param allChanged - Every changed path / 全変更パス
 * @returns Normalized paths of the documents to check / 検査対象の文書
 */
export function styleCheckedDocs(allChanged: string[]): string[] {
  return allChanged.map(norm).filter((f) => f.endsWith('.md') && !EXEMPT_RE.test(f));
}

/**
 * docs-style for a change that carries code as well as Markdown. The
 * documentation-only path owns the check when every file is a doc, so this
 * stays empty there and the check is never reported twice (task 1876).
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path / 全変更パス
 * @returns One docs-style check, or none when no checked Markdown changed or the change is docs-only / 検査結果
 */
export async function mixedDocsStyleChecks(
  workdir: string,
  allChanged: string[],
): Promise<VerificationCheck[]> {
  if (isDocsOnlyChange(allChanged)) return [];
  const docs = styleCheckedDocs(allChanged);
  return docs.length ? [await docsStyleCheck(workdir, docs)] : [];
}

/**
 * CI's "Docs follow the style rules", limited to the changed docs: fails only
 * on a violation in a file this diff changed, so existing debt never blocks.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path / 全変更パス
 * @returns The docs-style check; ran=false when the script or its exceptions cannot be loaded / 検査結果
 */
export async function docsStyleCheck(
  workdir: string,
  allChanged: string[],
): Promise<VerificationCheck> {
  const script = join(workdir, STYLE_SCRIPT);
  const ignore = join(workdir, STYLE_IGNORE);
  if (!existsSync(script)) return notRun('docs-style: script not present (skipped)');
  let mod: StyleModule;
  let allow: Map<string, Set<string>>;
  try {
    mod = createRequire(import.meta.url)(script) as StyleModule;
    allow = mod.allowMap(JSON.parse(readFileSync(ignore, 'utf8')).exceptions);
  } catch {
    return notRun('docs-style: script or exception list could not be loaded (skipped)');
  }
  const problems: string[] = [];
  const files = new Set<string>();
  try {
    for (const raw of allChanged) {
      const f = norm(raw);
      // Every format the docs exemption accepts is read here (CI itself reads *.md
      // only), so no exempted document goes unmeasured. The archive stays exempt.
      if (!isDocFile(f) || EXEMPT_RE.test(f)) continue;
      const abs = join(workdir, f);
      if (!existsSync(abs)) continue;
      for (const v of mod.styleViolations(readFileSync(abs, 'utf8'), allow.get(f))) {
        problems.push(`${f}:${v.line} ${v.rule} "${v.char}"`);
        files.add(f);
      }
    }
  } catch {
    // An unreadable doc means the rules were not applied, so it must not read as a pass.
    return notRun('docs-style: a changed doc could not be read (skipped)');
  }
  return {
    name: 'docs-style',
    ran: true,
    ok: problems.length === 0,
    errorCount: problems.length,
    failureFiles: problems.length ? [...files] : undefined,
    details: problems.length
      ? `この差分の文書がスタイル規則に違反しています:\n${problems.join('\n')}`.slice(
          0,
          MAX_DETAIL_CHARS,
        )
      : 'docs-style: この差分の文書に違反はありません',
  };
}
