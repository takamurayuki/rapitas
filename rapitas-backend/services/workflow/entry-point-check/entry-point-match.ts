/**
 * entry-point-match
 *
 * Pure matching of the plan's `## 本番の入口` rows against the text of the changed
 * test files (task 1902). Not responsible for reading the plan or the diff, or
 * for judging whether a test really goes through the entry (the verifier does).
 */
import type { EntryPointRow } from '../entry-point-table';

/** A name the entry column asks a test to mention. */
export interface EntryName {
  kind: 'symbol' | 'file' | 'module';
  name: string;
  /** Parent directory of an `index.*` entry, which imports name instead of the file. */
  dir?: string;
}

/** Rows no test mentions, and rows with no checkable name. */
export interface EntryRowEvaluation {
  missing: EntryPointRow[];
  unchecked: EntryPointRow[];
}

const FILE_EXT =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|rs|py|go|java|kt|rb|dart|vue|svelte|json|ya?ml|md|sh|ps1|toml|sql|prisma|css)$/;
const JS_EXT = /\.([cm]?[jt]s|[jt]sx)$/;
const HTTP_METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const HYPHENATED = /^[A-Za-z0-9_$]+(-[A-Za-z0-9_$]+)+$/;

function classify(span: string): EntryName | null {
  // A trailing argument list goes first: it may contain the spaces rejected below.
  const text = span
    .trim()
    .replace(/\([^()]*\)$/, '')
    .replace(/\\/g, '/');
  if (!text || /\s/.test(text) || text.startsWith('/') || HTTP_METHOD.test(text)) return null;
  const bare = text.replace(/:\d+(-\d+)?$/, '');
  if (/(?<!:):(?!:)/.test(bare)) return null; // a route such as tasks/:id
  if (FILE_EXT.test(bare)) {
    const parts = bare.split('/');
    const name = parts[parts.length - 1]!;
    const dir = name.startsWith('index.') ? parts[parts.length - 2] : undefined;
    return { kind: 'file', name, ...(dir ? { dir } : {}) };
  }
  if (bare.includes('/')) return null;
  const last = bare.split(/\.|::/).pop() ?? '';
  if (IDENTIFIER.test(last)) return { kind: 'symbol', name: last };
  return HYPHENATED.test(bare) ? { kind: 'module', name: bare } : null;
}

/**
 * The checkable names written in backticks in one entry cell.
 *
 * NOTE: A name right after 「が呼ぶ」 is the part the entry calls, not the entry
 * itself (task 1898's real row). No other phrasing is interpreted.
 *
 * @param entry - The 本番の入口 cell / 入口の列
 * @returns Names, empty when the cell has nothing to check / 名前（無ければ空）
 */
export function extractEntryNames(entry: string): EntryName[] {
  const names: EntryName[] = [];
  for (const match of entry.matchAll(/`([^`]+)`/g)) {
    if (entry.slice(0, match.index).trimEnd().endsWith('が呼ぶ')) continue;
    const name = classify(match[1]!);
    if (name) names.push(name);
  }
  return names;
}

/**
 * Identity of a row across rounds: component and entry wording, width and
 * whitespace folded.
 *
 * @param row - Table row / 表の行
 * @returns Key / キー
 */
export function rowKey(row: Pick<EntryPointRow, 'component' | 'entry'>): string {
  const fold = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
  return JSON.stringify([fold(row.component), fold(row.entry)]);
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// NOTE: A mock.module / vi.mock specifier replaces the entry, so it is not a use of it.
const MOCK_SPECIFIER = /\b(mock\.module|vi\.mock|jest\.mock)\s*\(\s*(['"`])[^'"`\r\n]*\2/g;
const IMPORT_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"`])([^'"`\r\n]+)\1/g;

interface TestText {
  text: string;
  /** Last path segment of every import specifier. */
  tails: Set<string>;
}

function readTest(content: string): TestText {
  const text = content.replace(MOCK_SPECIFIER, '$1(');
  const tails = new Set<string>();
  for (const match of text.matchAll(IMPORT_SPECIFIER)) {
    const tail = match[2]!.replace(/\/+$/, '').split('/').pop();
    if (tail) tails.add(tail);
  }
  return { text, tails };
}

function mentions(test: TestText, { kind, name, dir }: EntryName): boolean {
  if (kind === 'module') return test.tails.has(name);
  if (kind === 'symbol') {
    // NOTE: A piece of a hyphenated word (`x` in `./x-postprocess`) is another name.
    return new RegExp(`(?<![A-Za-z0-9_$]-?)${escapeRegex(name)}(?!-?[A-Za-z0-9_$])`).test(
      test.text,
    );
  }
  if (new RegExp(`(?<![A-Za-z0-9_$.-])${escapeRegex(name)}(?![A-Za-z0-9_])`).test(test.text)) {
    return true;
  }
  if (!JS_EXT.test(name)) return false;
  const stem = name.replace(JS_EXT, '');
  return [stem, `${stem}.js`, ...(dir ? [dir] : [])].some((tail) => test.tails.has(tail));
}

/**
 * Judge every row: it passes when any one of its names appears in any test.
 *
 * @param rows - Rows that need an entry-point test / 照合する行
 * @param testContents - Text of the changed test files / 差分のテストの本文
 * @returns Missing and unchecked rows / 欠けた行と確かめなかった行
 */
export function evaluateEntryRows(
  rows: readonly EntryPointRow[],
  testContents: readonly string[],
): EntryRowEvaluation {
  const tests = testContents.map(readTest);
  const result: EntryRowEvaluation = { missing: [], unchecked: [] };
  for (const row of rows) {
    const names = extractEntryNames(row.entry);
    if (names.length === 0) result.unchecked.push(row);
    else if (!names.some((name) => tests.some((t) => mentions(t, name)))) result.missing.push(row);
  }
  return result;
}
