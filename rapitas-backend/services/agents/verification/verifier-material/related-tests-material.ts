/**
 * related-tests-material
 *
 * For the files a disputed finding names, lists the existing test files (paths only)
 * that import them, so the verifier seat can tell "no test exists" from "a test exists
 * but was not shown". Read-only and never throws; failures become notes.
 * Not responsible for choosing which files are named (collect-verifier-material.ts),
 * nor for listing test names.
 *
 * NOTE: Import extraction and resolution are scripts/import-graph/scan-imports.cjs
 * (decision of 2026-12-16), so the verifier seat and the CI import graph agree on what
 * an import is; the seat inherits that script's rules, quirks included.
 */
import { createRequire } from 'node:module';
import { posix } from 'node:path';

/** Result of reading one file: its lines, or why it was refused. */
export type RelatedTestRead = { lines: string[] } | { refused: string };

/** The two scan-imports.cjs functions used here. */
export interface ImportScanner {
  extractImports: (src: string) => { spec: string }[];
  resolveSpecifier: (
    fromFile: string,
    rawSpec: string,
    files: Set<string>,
    aliases: { prefix: string; targets: string[] }[],
  ) => string | null;
}

const SCANNER_RELATIVE_PATH = '../../../../../scripts/import-graph/scan-imports.cjs';
let scannerPath = SCANNER_RELATIVE_PATH;

/**
 * Point the loader at another file, or back at the default with null. Tests only.
 *
 * @param path - Path relative to this module, or null / 読込先。null で既定に戻す
 */
export function setScannerPathForTest(path: string | null): void {
  // NOTE: mock.module('node:module') hangs bun, so a real missing file is the only way to
  // reproduce the load failure through the production entry.
  scannerPath = path ?? SCANNER_RELATIVE_PATH;
}

/**
 * Load scan-imports.cjs at run time.
 *
 * @returns The scanner, or null when the file is missing or has an unexpected shape / 読めなければ null
 */
export function loadImportScanner(): ImportScanner | null {
  // NOTE: Loaded lazily, not with a static import — a missing file must degrade to
  // "0 related tests + one note line" instead of failing the whole module load.
  try {
    const mod = createRequire(import.meta.url)(scannerPath) as Partial<ImportScanner>;
    if (typeof mod.extractImports !== 'function' || typeof mod.resolveSpecifier !== 'function') {
      return null;
    }
    return { extractImports: mod.extractImports, resolveSpecifier: mod.resolveSpecifier };
  } catch {
    return null;
  }
}

/** Injectable I/O. */
export interface RelatedTestsDeps {
  git: (args: string[], cwd: string) => Promise<string>;
  read: (rel: string) => Promise<RelatedTestRead>;
  /** All listed (tracked or untracked, not ignored) files, `/`-separated. */
  listed: Set<string>;
  /** Import scanner; null means "could not be loaded" (tests inject it). Defaults to scan-imports.cjs. */
  scan?: ImportScanner | null;
  /** Loader used when `scan` is undefined; tests inject a failing one. Defaults to loadImportScanner. */
  loadScanner?: () => ImportScanner | null;
}

export const MAX_TEST_FILES_PER_TARGET = 10;
export const MAX_RELATED_TESTS_CHARS = 6000;

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const strip = (p: string) => p.replace(SCRIPT_EXT_RE, '');
const SECTION_TITLE = '### 名指しファイルを import する既存テスト（パス）';

/**
 * Whether test source imports the target.
 *
 * @param testPath - Test file, repo-relative with `/` / テストのパス
 * @param source - Test file text / テスト本文
 * @param target - Named file, repo-relative with `/` / 名指しされたファイル
 * @param listed - Existing files; the target itself is always counted as existing / 実在するファイル
 * @param scan - Import scanner / import 解析
 * @returns True when a static, dynamic or require import resolves to target / import していれば true
 */
export function importsTarget(
  testPath: string,
  source: string,
  target: string,
  listed: Set<string> | undefined,
  scan: ImportScanner,
): boolean {
  const files = new Set(listed ?? []);
  files.add(target);
  return scan
    .extractImports(source)
    .some(({ spec }) => scan.resolveSpecifier(testPath, spec, files, []) === target);
}

/** Words git grep can find for a named file; an index file is imported as `./dir` or `./index`. */
function searchTerms(target: string): string[] {
  const stripped = strip(target);
  return posix.basename(stripped) === 'index'
    ? [posix.basename(posix.dirname(stripped)), 'index']
    : [posix.basename(stripped)];
}

async function relatedFor(
  target: string,
  grepHits: string[],
  deps: RelatedTestsDeps,
  scan: ImportScanner,
  read: RelatedTestsDeps['read'],
  note: (text: string) => void,
): Promise<{ lines: string[]; incomplete: boolean }> {
  const isIndex = posix.basename(strip(target)) === 'index';
  let hits = grepHits;
  // NOTE: `import '.'`, `'../'` and the like name no word git grep could find, yet they reach
  // an index file from the same directory or any directory below it, so every listed
  // test there is a candidate; importsTarget still decides.
  if (isIndex) {
    const dir = posix.dirname(target);
    const prefix = dir === '.' ? '' : `${dir}/`;
    hits = [...hits, ...[...deps.listed].filter((f) => f.startsWith(prefix))];
  }
  const candidates = [...new Set(hits.map((h) => h.replace(/\\/g, '/')))]
    .filter((f) => f !== target && deps.listed.has(f) && TEST_FILE_RE.test(f))
    .sort();
  const lines: string[] = [];
  let omitted = 0;
  let incomplete = false;
  for (const test of candidates) {
    const file = await read(test);
    if ('refused' in file) {
      note(`${test} ${file.refused}`);
      incomplete = true;
      continue;
    }
    if (!importsTarget(test, file.lines.join('\n'), target, deps.listed, scan)) continue;
    if (lines.length >= MAX_TEST_FILES_PER_TARGET) omitted++;
    else lines.push(`  - ${test}`);
  }
  if (omitted > 0) lines.push(`  - （テストファイルはほかに ${omitted} 件、省略）`);
  return { lines, incomplete };
}

/**
 * Render the existing tests that import each named file.
 *
 * @param root - Worktree root / 作業ツリー
 * @param targets - Named files, repo-relative / 名指しされたファイル
 * @param deps - Git runner, reader and file list / 差し替え用 I/O
 * @returns Markdown section and notes; section is empty when nothing was named / 節と注記
 */
export async function renderRelatedTests(
  root: string,
  targets: string[],
  deps: RelatedTestsDeps,
): Promise<{ section: string; notes: string[] }> {
  const notes: string[] = [];
  const blocks: string[] = [];
  // A named test file is still searched: other tests may import it. relatedFor drops the file itself.
  const named = [...new Set(targets.map((t) => t.replace(/\\/g, '/')))];
  if (named.length === 0) return { section: '', notes };
  const scan = deps.scan === undefined ? (deps.loadScanner ?? loadImportScanner)() : deps.scan;
  if (!scan) {
    return {
      section: `${SECTION_TITLE}\n（import 解析器を読み込めないため、関連テストは調べていません。0件として扱いますが、無いことの確認ではありません）`,
      notes,
    };
  }
  // NOTE: One git grep for every named file and one read per test file — a call per file
  // took seconds when a finding named dozens of files. importsTarget still decides per target.
  let grepHits: string[] = [];
  let grepFailed = false;
  try {
    const terms = [...new Set(named.flatMap(searchTerms))];
    const out = await deps.git(
      ['grep', '-l', '-z', '-I', '-F', '--untracked', ...terms.flatMap((t) => ['-e', t])],
      root,
    );
    grepHits = out.split('\0').filter(Boolean);
  } catch (err) {
    // Exit code 1 means "no match", not a failure.
    if ((err as { code?: unknown }).code !== 1) grepFailed = true;
  }
  const cache = new Map<string, Promise<RelatedTestRead>>();
  const read: RelatedTestsDeps['read'] = (rel) => {
    if (!cache.has(rel)) cache.set(rel, deps.read(rel));
    return cache.get(rel)!;
  };
  const noted = new Set<string>();
  for (const target of named) {
    try {
      if (grepFailed) {
        notes.push(`${target} を import するテストの検索に失敗しました`);
      }
      const { lines, incomplete } = grepFailed
        ? { lines: [], incomplete: true }
        : await relatedFor(target, grepHits, deps, scan, read, (t) => {
            // The same unreadable test is reported once, not once per target.
            if (!noted.has(t)) notes.push(t);
            noted.add(t);
          });
      const none = incomplete
        ? '調査を完了できませんでした（検索の失敗または読めないテストがあり、「無い」とは言えません。注記を参照）'
        : '該当なし（調査済み。import しているテストファイルは見つかりませんでした）';
      blocks.push(
        lines.length > 0
          ? `- ${target}\n${lines.join('\n')}${incomplete ? '\n  - （一部のテストは読めなかったため、この一覧は不完全です）' : ''}`
          : `- ${target}: ${none}`,
      );
    } catch (err) {
      notes.push(`${target} の関連テストの調査に失敗しました（${String(err).slice(0, 100)}）`);
    }
  }
  if (blocks.length === 0) return { section: '', notes };
  let body = blocks.join('\n');
  if (body.length > MAX_RELATED_TESTS_CHARS) {
    body = `${body.slice(0, MAX_RELATED_TESTS_CHARS)}\n（文字数の上限 ${MAX_RELATED_TESTS_CHARS} を超えたため以降は省略）`;
  }
  return { section: `${SECTION_TITLE}\n${body}`, notes };
}
