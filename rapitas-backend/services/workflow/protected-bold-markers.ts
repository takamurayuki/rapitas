/**
 * protected-bold-markers
 *
 * Blanks Markdown bold markers so the protected-path token scan does not read them
 * as globs (task 2057). Not responsible for judging paths; a doubtful `**` is kept,
 * so it still counts as a mention.
 */

/** A code span (group 1, skipped), or a run of exactly two asterisks. */
const MARK_RE = /(`+[^`]*`+)|(?<!\*)\*\*(?!\*)/g;
/** A JSON `\n` / `\r` / `\t` in raw text; `\tests\` is a path separator and is left alone. */
const ESCAPE_RE = /\\[nrt](?![\w]*[\\/])/g;

/** Offsets of the bold markers of one line. */
function boldMarkers(line: string): number[] {
  // Same length as the line, so offsets hold; only used to read the neighbors.
  const view = line.replace(ESCAPE_RE, '  ');
  const found: number[] = [];
  let open: number | null = null;
  for (const m of view.matchAll(MARK_RE)) {
    if (m[1]) continue;
    const at = m.index;
    const before = view.charAt(at - 1);
    const after = view.slice(at + 2, at + 4);
    const spaceBefore = !/\S/.test(before);
    const spaceAfter = !/^\S/.test(after);
    // The order matters: a lone marker first, then separators, then closing before opening.
    if (spaceBefore && spaceAfter) found.push(at);
    else if (/[\\/]/.test(before) || /^[\\/]/.test(after)) continue;
    else if (open !== null && !spaceBefore && !/^(?:[\w@{]|[.\-]\w)/.test(after)) {
      found.push(open, at);
      open = null;
    } else if (!/[\w.@\-}]/.test(before) && !spaceAfter && !/^\.\w/.test(after)) {
      // `.` + word is an extension glob such as `**.ts`, never an opening marker.
      open = at;
    }
  }
  return found;
}

/**
 * Replace bold markers and lone `**` with spaces, keeping length and line breaks.
 *
 * @param text - Markdown or raw question text / Markdown または質問の生テキスト
 * @returns Text of the same length / 同じ長さのテキスト
 */
export function blankBoldMarkers(text: string): string {
  return text.replace(/[^\n]+/g, (line) => {
    const chars = line.split('');
    for (const at of boldMarkers(line)) chars[at] = chars[at + 1] = ' ';
    return chars.join('');
  });
}
