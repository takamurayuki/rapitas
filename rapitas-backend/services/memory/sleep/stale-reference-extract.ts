/**
 * stale-reference-extract
 *
 * Pulls the file paths and function names a knowledge entry points at out of
 * its text, conservatively: a path needs a `/` and a known source extension,
 * a function must be written as `name()` inside backticks. Pure.
 */

const EXT = 'tsx|ts|mjs|cjs|js|rs|prisma|json|md|py|go|yml|yaml|toml|css';
const PATH_RE = new RegExp(
  String.raw`[A-Za-z0-9_.@\[\]-]*(?:/[A-Za-z0-9_.@\[\]-]+)+\.(?:${EXT})(?![A-Za-z0-9_])`,
  'g',
);
const BACKTICK_RE = /`([^`\n]+)`/g;
const FUNCTION_RE = /^([A-Za-z_$][\w$]{3,})\([^()]*\)$/;

/** What an entry refers to. */
export interface EntryReferences {
  paths: string[];
  functions: string[];
}

/**
 * Extract the referenced paths and functions.
 *
 * Paths: `:line` suffixes are dropped (the regex stops at the extension),
 * a leading `./` is removed, and absolute paths or URLs are skipped (they
 * cannot be checked against a repository tree).
 *
 * @param text - Title and content. / 題名と本文
 * @returns Unique references. / 参照の一覧
 */
export function extractReferences(text: string): EntryReferences {
  const paths = new Set<string>();
  for (const m of text.matchAll(PATH_RE)) {
    const start = m.index ?? 0;
    const before = text.slice(Math.max(0, start - 3), start);
    // `https://host/x.md` or `/c/Projects/...`: not a repository-relative path.
    if (before.endsWith(':') || before.endsWith('/') || m[0].startsWith('/')) continue;
    const p = m[0].replace(/^\.\//, '');
    if (p.includes('..') || !p.includes('/')) continue;
    paths.add(p);
  }
  const functions = new Set<string>();
  for (const m of text.matchAll(BACKTICK_RE)) {
    const f = FUNCTION_RE.exec(m[1].trim());
    if (f) functions.add(f[1]);
  }
  return { paths: [...paths], functions: [...functions] };
}
