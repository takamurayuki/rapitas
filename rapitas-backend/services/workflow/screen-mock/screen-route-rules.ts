/**
 * screen-route-rules
 *
 * Turns an app-router folder or a next.config pattern into one token list and tells whether two
 * of them can serve the same URL (#2299). Pure functions; an input it cannot interpret is `null`.
 * Not responsible for reading files or for deciding whether a question is asked.
 */

/** One token of a route: `value: null` stands for any segment. */
type Token = { value: string | null; repeat: 'once' | 'optional' | 'star' };

export type RoutePattern = Token[];

const ONE: Token = { value: null, repeat: 'once' };
const OPTIONAL: Token = { value: null, repeat: 'optional' };
const STAR: Token = { value: null, repeat: 'star' };
const MANY = [ONE, STAR];

/** A segment with any of these is syntax this module does not read. */
const SYNTAX = /[(){}\\[\]:*?+]/;

// Lower-cased: a match that differs only by case is treated as the same route.
const literal = (segment: string): Token => ({ value: segment.toLowerCase(), repeat: 'once' });

/**
 * The URL spelling of a literal segment. Next.js serves a folder's `%5F` as `_`, which is how a
 * URL starting with an underscore is written without making the folder private.
 *
 * @param segment - Folder name or source segment / フォルダ名かパターンの1区画
 * @returns The segment with `%5F` decoded / `%5F` を戻した区画
 */
export const urlSegmentOf = (segment: string): string => segment.replace(/%5F/g, '_');

/** `[x]`, `[...x]`, `[[...x]]` or a literal folder name. */
function folderTokens(segment: string): Token[] | null {
  if (/^\[\[\.\.\.[^[\]]+\]\]$/.test(segment)) return [STAR];
  if (/^\[\.\.\.[^[\]]+\]$/.test(segment)) return MANY;
  if (/^\[[^[\].]+\]$/.test(segment)) return [ONE];
  const name = urlSegmentOf(segment);
  // Any other percent-encoding is not compared, since its decoded form may name the same URL.
  return SYNTAX.test(name) || name.includes('%') ? null : [literal(name)];
}

/**
 * The route of an app-router folder.
 *
 * @param segments - Folders below `src/app` / `src/app` より下のフォルダ
 * @param side - `deleted` reads slots and private folders as unreadable; `remaining` drops slots
 *   and reports private folders / 消した側か残る側か
 * @returns The pattern, `private` for a remaining file that is not a route, or null when it cannot
 *   be interpreted / 道筋、道筋ではない、解釈できない
 */
export function appRouteOf(
  segments: readonly string[],
  side: 'deleted' | 'remaining',
): RoutePattern | 'private' | null {
  if (side === 'remaining' && segments.some((s) => s.startsWith('_'))) return 'private';
  const pattern: RoutePattern = [];
  for (const segment of segments) {
    // A whole `(name)` is a route group; `(.)name` is an intercepting route and stays unreadable.
    if (/^\([^().]+\)$/.test(segment)) continue;
    if (segment.startsWith('@') || segment.startsWith('_')) {
      if (side === 'remaining') continue;
      return null;
    }
    const tokens = folderTokens(segment);
    if (!tokens) return null;
    pattern.push(...tokens);
  }
  return pattern;
}

/**
 * The pattern of a `source` or a same-origin `destination` of next.config.
 *
 * @param text - Path starting with `/` / `/` で始まるパス
 * @returns The pattern, or null when it uses syntax this module does not read / 読めなければ null
 */
export function sourcePatternOf(text: string): RoutePattern | null {
  if (!text.startsWith('/')) return null;
  const pattern: RoutePattern = [];
  for (const segment of text.split('/').filter(Boolean)) {
    const param = /^:\w+([*+?])?$/.exec(segment);
    const tokens = !param
      ? folderTokens(segment)
      : param[1] === '*'
        ? [STAR]
        : param[1] === '+'
          ? MANY
          : [param[1] === '?' ? OPTIONAL : ONE];
    if (!tokens) return null;
    pattern.push(...tokens);
  }
  return pattern;
}

/**
 * Whether at least one URL matches both patterns, so a partial overlap counts.
 *
 * @param a - Pattern / 道筋
 * @param b - Pattern / 道筋
 * @returns True when they share a URL / 両方に当たる URL があれば true
 */
export function patternsOverlap(a: RoutePattern, b: RoutePattern): boolean {
  const seen = new Set<string>();
  const match = (i: number, j: number): boolean => {
    if (i === a.length && j === b.length) return true;
    const key = `${i}:${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const x = a[i];
    const y = b[j];
    if (x && x.repeat !== 'once' && match(i + 1, j)) return true;
    if (y && y.repeat !== 'once' && match(i, j + 1)) return true;
    if (!x || !y || (x.value !== null && y.value !== null && x.value !== y.value)) return false;
    return match(x.repeat === 'star' ? i : i + 1, y.repeat === 'star' ? j : j + 1);
  };
  return match(0, 0);
}
