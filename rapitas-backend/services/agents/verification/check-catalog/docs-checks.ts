/**
 * check-catalog/docs-checks
 *
 * The two checks a documentation-only change carries instead of a test run
 * (task 1713): `docs-only` marks that every changed file is documentation, and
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
import { isDocsOnlyChange } from '../docs-only-files';

const STYLE_SCRIPT = 'scripts/docs/check-docs-style.cjs';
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
      // The script only reads Markdown, outside the archive; CI measures nothing else either.
      if (!f.toLowerCase().endsWith('.md') || EXEMPT_RE.test(f)) continue;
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
