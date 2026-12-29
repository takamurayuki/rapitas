/**
 * conflict-prone-files
 *
 * The files two parallel tasks must never both touch (task 1552, やること 8)
 * and the small glob helpers (matching, and whether two globs can meet) the
 * parallel-safety rules share. Split out of parallel-safety-rules.ts for the
 * file-size limit. Not responsible for judging a pair.
 */

/**
 * How far a conflict-prone kind reaches.
 * - `pair`: the collision is textual or regenerated output, so it only happens
 *   when BOTH tasks touch the same kind (two schema edits).
 * - `any`: the change alters what every other task builds or checks against
 *   (dependencies, shared config), so one side alone is enough to refuse.
 */
export type ConflictProneScope = 'pair' | 'any';

/** One conflict-prone file rule. */
export interface ConflictProneRule {
  /** Suffix glob. / パターン */
  pattern: string;
  /** Why it conflicts. / 理由 */
  reason: string;
  /** Rules with the same kind collide with each other. / 種類 */
  kind: string;
  /** See ConflictProneScope. / 効く範囲 */
  scope: ConflictProneScope;
}

/**
 * Files two parallel tasks must not both touch, with the reason. Matched as a
 * path suffix starting at a `/` boundary, so repo- and package-relative paths
 * both hit. `*` stays inside one segment, `**` spans any depth.
 *
 * NOTE: 2026-11-27 the user asked that a task not touching the schema may run
 * next to one that does. Pair-scoped kinds now refuse only when both sides hit
 * the same kind; before, one side alone refused every pair (task 1567 waited
 * behind 1553 although they shared no file).
 */
export const CONFLICT_PRONE_FILE_RULES: ReadonlyArray<ConflictProneRule> = [
  // NOTE: Removed the messages/{ja,en}.json rules (task 2293): they are generated from
  // messages/fragments/ and rebuilt when a branch takes in the base (task 1654).
  {
    pattern: 'rapitas-backend/routes/*/index.ts',
    reason: 'generated route barrel',
    kind: 'route-barrel',
    scope: 'pair',
  },
  {
    pattern: '.baselines/**',
    reason: 'line-count baselines that both tasks would rewrite',
    kind: 'baselines',
    scope: 'pair',
  },
  {
    pattern: 'rapitas-backend/prisma/schema/**',
    reason: 'schema change needs a restart and CI checks generated-file sync',
    kind: 'schema',
    scope: 'pair',
  },
  {
    pattern: 'rapitas-backend/prisma/schema.desktop/**',
    reason: 'generated from the schema; CI checks it is in sync',
    kind: 'schema',
    scope: 'pair',
  },
  {
    pattern: 'rapitas-backend/src/generated/*-init-sql.ts',
    reason: 'generated from the schema; CI checks it is in sync',
    kind: 'schema',
    scope: 'pair',
  },
  { pattern: '**/package.json', reason: 'dependency change', kind: 'dependencies', scope: 'any' },
  { pattern: 'pnpm-lock.yaml', reason: 'lockfile', kind: 'dependencies', scope: 'any' },
  { pattern: 'bun.lock', reason: 'lockfile', kind: 'dependencies', scope: 'any' },
  { pattern: 'bun.lockb', reason: 'lockfile', kind: 'dependencies', scope: 'any' },
  { pattern: 'package-lock.json', reason: 'lockfile', kind: 'dependencies', scope: 'any' },
  { pattern: 'Cargo.lock', reason: 'lockfile', kind: 'dependencies', scope: 'any' },
  // NOTE: pair-scoped — it only lists variables, so one side editing it cannot break the other (2026-11-27).
  { pattern: '.env.example', reason: 'shared configuration', kind: 'env-example', scope: 'pair' },
  {
    pattern: '**/eslint.config.mjs',
    reason: 'shared lint configuration changes every result',
    kind: 'shared-config',
    scope: 'any',
  },
  {
    pattern: 'eslint-shared.mjs',
    reason: 'shared lint configuration changes every result',
    kind: 'shared-config',
    scope: 'any',
  },
  {
    pattern: '**/tsconfig*.json',
    reason: 'shared compiler configuration',
    kind: 'shared-config',
    scope: 'any',
  },
];

/** Package folders plans omit when they write package-relative paths. */
export const PACKAGE_DIR_RE = /^rapitas-(?:backend|frontend|desktop|mobile)\//;
/** Glob literal prefixes this shallow are too wide to compare (e.g. `rapitas-backend/services/`). */
export const MIN_PATTERN_PREFIX_SEGMENTS = 3;

/** Forward slashes, no leading `./`. */
export const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile a glob (`*`, `**` only) into a suffix regex anchored at `/` or start.
 *
 * @param glob - Pattern / パターン
 * @returns Regex / 正規表現
 */
export function globToSuffixRegex(glob: string): RegExp {
  let body = '';
  const g = normPath(glob);
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith('**/', i)) {
      body += '(?:.*/)?';
      i += 2;
    } else if (g.startsWith('**', i)) {
      body += '.*';
      i += 1;
    } else if (g[i] === '*') {
      body += '[^/]*';
    } else {
      body += escapeRe(g[i]!);
    }
  }
  return new RegExp(`(?:^|/)${body}$`);
}

const APPEND_ONLY_MANIFEST_RE =
  /^(?:(?:rapitas-backend\/)?scripts\/)?(?:ci-gate-tests|sqlite-compat-tests|route-regression-tests)\.txt$/;

/**
 * Whether `file` is an append-only gate list (one test path per line).
 *
 * NOTE: Two tasks that each add a line to such a list do not collide in meaning, and git keeps
 * both lines when they land in different places, so the overlap rules skip these files. The set
 * is closed on purpose: a new manifest must be added here, not matched by `*-tests.txt`.
 *
 * @param file - Path, `/` or `\` separated / パス
 * @returns True for the three gate lists / 追記専用リストならtrue
 */
export function isAppendOnlyManifest(file: string): boolean {
  return APPEND_ONLY_MANIFEST_RE.test(file.replace(/\\/g, '/'));
}

const GENERATED_MESSAGE_BUNDLE_RE = /^(?:rapitas-frontend\/)?messages\/(?:ja|en)\.json$/;

/**
 * Whether `file` is a message bundle generated from messages/fragments/.
 *
 * NOTE: syncBaseIntoBranch rebuilds a conflicted bundle from its sources, so two tasks sharing
 * only bundles do not need to wait; the fragments are still compared as ordinary files.
 *
 * @param file - Repo- or package-relative path, `/` or `\` separated / パス
 * @returns True for the two generated bundles / 生成された文言ファイルならtrue
 */
export function isGeneratedMessageBundle(file: string): boolean {
  return GENERATED_MESSAGE_BUNDLE_RE.test(normPath(file));
}

/**
 * Whether `file` matches `glob`, also trying the glob without its package folder.
 *
 * @param glob - Pattern / パターン
 * @param file - Path / パス
 * @returns Match / 一致するか
 */
export function globHits(glob: string, file: string): boolean {
  const f = normPath(file);
  if (globToSuffixRegex(glob).test(f)) return true;
  const stripped = normPath(glob).replace(PACKAGE_DIR_RE, '');
  return stripped !== normPath(glob) && globToSuffixRegex(stripped).test(f);
}

/** Shapes this module cannot reason about; the caller keeps its own verdict. */
const UNDECIDABLE_CHARS_RE = /[{}[\]()!?]/;

/** Segments of a package-relative pattern, or null when it cannot be judged. */
function decidableSegments(pattern: string): string[] | null {
  const body = normPath(pattern).replace(PACKAGE_DIR_RE, '');
  if (UNDECIDABLE_CHARS_RE.test(body)) return null;
  const segments = body.split('/');
  const unclear = segments.some(
    (s) => s === '' || s === '.' || s === '..' || (s !== '**' && s.includes('**')),
  );
  // A leading wildcard segment hits at any depth under globHits' suffix match.
  const floating = segments[0] !== '**' && segments[0]!.includes('*');
  return unclear || floating ? null : segments;
}

/** Whether two single segments (`*` never crosses `/`) can name the same entry. */
function segmentsMeet(a: string, b: string): boolean {
  const starA = a.includes('*');
  const starB = b.includes('*');
  if (!starA && !starB) return a === b;
  if (!starA) return globToSuffixRegex(b).test(a);
  if (!starB) return globToSuffixRegex(a).test(b);
  // Both open: only the fixed head and tail can rule a shared name out.
  const head = (s: string) => s.slice(0, s.indexOf('*'));
  const tail = (s: string) => s.slice(s.lastIndexOf('*') + 1);
  return (
    (head(a).startsWith(head(b)) || head(b).startsWith(head(a))) &&
    (tail(a).endsWith(tail(b)) || tail(b).endsWith(tail(a)))
  );
}

/** Whether two segment lists can name the same path; `**` spans zero or more. */
function pathsMeet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 && b.length === 0) return true;
  if (a[0] === '**' || b[0] === '**') {
    const spans = (deep: readonly string[], other: readonly string[]) =>
      deep[0] === '**' &&
      (pathsMeet(deep.slice(1), other) || (other.length > 0 && pathsMeet(deep, other.slice(1))));
    return spans(a, b) || spans(b, a);
  }
  if (a.length === 0 || b.length === 0) return false;
  return segmentsMeet(a[0]!, b[0]!) && pathsMeet(a.slice(1), b.slice(1));
}

/**
 * Whether two globs, read from the same root, provably cannot name the same
 * path. `false` means "may meet or cannot tell", never "they do meet".
 *
 * @param a - One pattern / 片方のパターン
 * @param b - Other pattern / もう片方のパターン
 * @returns True only when disjoint is proven / 当たり得ないと証明できた場合のみ true
 */
export function patternsCannotMeet(a: string, b: string): boolean {
  const sa = decidableSegments(a);
  const sb = decidableSegments(b);
  return sa !== null && sb !== null && !pathsMeet(sa, sb);
}
