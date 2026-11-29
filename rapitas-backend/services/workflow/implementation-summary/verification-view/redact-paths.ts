/**
 * redact-paths
 *
 * Removes absolute paths from command output before it leaves the server:
 * worktree paths become relative, anything else keeps only its last name.
 * Pure; the caller supplies the roots.
 */

/** Known directories to rewrite. */
export interface RedactRoots {
  worktreePaths?: string[];
  homeDirs?: string[];
  tmpDirs?: string[];
}

const SEP = '[\\\\/]+';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches every spelling of one directory: `\`, `/`, JSON `\\`, `/c/`, any case. */
function rootSource(root: string): string | null {
  const parts = root.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const drive = /^([A-Za-z]):$/.exec(parts[0])?.[1];
  const head = drive
    ? `(?:${drive}:|${SEP}mnt${SEP}${drive}|${SEP}${drive})`
    : `${SEP}${escapeRegExp(parts[0])}`;
  const rest = parts.slice(1).map((p) => SEP + escapeRegExp(p));
  return `(?<![\\w.-])(?:file:/{2,3})?${head}${rest.join('')}`;
}

// A following word or extension means a sibling (`task-1` vs `task-12`).
const BOUNDARY = '(?![\\w-]|\\.\\w)';

function longestFirst(roots: string[] | undefined): string[] {
  return [...new Set(roots ?? [])].sort((a, b) => b.length - a.length);
}

const CHAR = '[^\\\\/\\s"\'<>|*?:,;]';
const WORD = `${CHAR}+`;
// Spaces are allowed only inside a segment that a separator follows ("Program Files").
const INNER = `${WORD}(?: ${WORD}){0,3}${SEP}`;
const ABSOLUTE_START = [
  'file:/{2,}(?:[A-Za-z]:)?[\\\\/]*',
  '(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]+',
  '(?<![\\w.:/\\\\-])\\\\{2,}(?=[\\w.$-]+[\\\\/])',
  // POSIX roots only after a non-path character, so URLs and API routes survive.
  '(?<![\\w.:/\\\\~-])/(?=(?:[a-z]/|(?:home|Users|tmp|var|opt|usr)(?![\\w.-])))',
].join('|');
const ABSOLUTE = new RegExp(`(?:${ABSOLUTE_START})(?:${INNER})*(?:${WORD})?`, 'g');

function externalName(match: string): string {
  const trailing = /[)\].]+$/.exec(match)?.[0] ?? '';
  const body = match.slice(0, match.length - trailing.length);
  const name =
    body
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop() ?? '';
  return `<外部パス>/${name}${trailing}`;
}

/**
 * Rewrite absolute paths in a text.
 *
 * @param text - Output or command line. / 出力やコマンド
 * @param roots - Worktree, home and temp directories. / 基準ディレクトリ
 * @returns Text without absolute paths. / 絶対パスを除いた文字列
 */
export function redactPaths(text: string, roots: RedactRoots): string {
  let out = text;
  for (const root of longestFirst(roots.worktreePaths)) {
    const source = rootSource(root);
    if (!source) continue;
    const pattern = new RegExp(`${source}(?:(${SEP})(?=[^\\\\/\\s"'])|${BOUNDARY})`, 'gi');
    out = out.replace(pattern, (_match, separator?: string) => (separator ? '' : '.'));
  }
  // Home and temp are replaced by their real value first: a user name with
  // spaces would otherwise survive the generic rule below.
  const placeholders = [
    ...longestFirst(roots.tmpDirs).map((root) => [root, '/tmp/~'] as const),
    ...longestFirst(roots.homeDirs).map((root) => [root, '/home/~'] as const),
  ];
  for (const [root, placeholder] of placeholders) {
    const source = rootSource(root);
    if (source) out = out.replace(new RegExp(source + BOUNDARY, 'gi'), placeholder);
  }
  return out.replace(ABSOLUTE, externalName);
}
