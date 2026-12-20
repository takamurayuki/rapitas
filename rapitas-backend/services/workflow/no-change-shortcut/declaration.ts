/**
 * no-change-shortcut/declaration
 *
 * Reads the machine block a researcher writes to declare "no change needed":
 * one `json:no-change` fence holding exactly `{"version":1,"noChange":true}`
 * (task 2023). Free text is never read. Not responsible for deciding whether
 * the shortcut applies (eligibility.ts).
 */

/** `invalid`: a block is there but it is not one well-formed declaration. */
export type NoChangeDeclaration = 'declared' | 'absent' | 'invalid';

const INFO = 'json:no-change';

/**
 * Bodies of the top-level `json:no-change` fences; `null` for an unclosed one.
 * Fences are walked line by line so a quoted example inside a longer fence is
 * never mistaken for a declaration.
 */
function declarationBodies(content: string): (string | null)[] {
  const bodies: (string | null)[] = [];
  let open: { marker: string; wanted: boolean; lines: string[] } | null = null;
  for (const line of content.split(/\r?\n/)) {
    if (open) {
      const closing = line.trimEnd();
      if (closing.startsWith(open.marker) && /^`+$/.test(closing)) {
        if (open.wanted) bodies.push(open.lines.join('\n'));
        open = null;
      } else {
        open.lines.push(line);
      }
      continue;
    }
    const fence = /^(`{3,})(.*)$/.exec(line);
    if (fence) open = { marker: fence[1]!, wanted: fence[2]!.trim() === INFO, lines: [] };
  }
  if (open?.wanted) bodies.push(null);
  return bodies;
}

/**
 * @param research - research.md body / 調査結果の本文
 * @returns Whether it declares "no change needed" / 宣言の有無と正しさ
 */
export function readNoChangeDeclaration(research: string | null | undefined): NoChangeDeclaration {
  if (!research) return 'absent';
  const bodies = declarationBodies(research);
  if (bodies.length === 0) return 'absent';
  const [body] = bodies;
  if (bodies.length > 1 || body == null) return 'invalid';
  try {
    const raw: unknown = JSON.parse(body);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
    const keys = Object.keys(raw).sort().join(',');
    const value = raw as { version?: unknown; noChange?: unknown };
    return keys === 'noChange,version' && value.version === 1 && value.noChange === true
      ? 'declared'
      : 'invalid';
  } catch {
    return 'invalid';
  }
}
