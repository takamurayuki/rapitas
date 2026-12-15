/**
 * excerpt
 *
 * Chooses which lines of a file (or sections of a plan) the verifier seat sees
 * and cuts them to a character budget with the omission spelled out. Pure; it
 * reads no file and knows nothing about findings.
 */

/** Total characters of code excerpts; kept below the 48,000 of the diff. */
export const MAX_CODE_CHARS = 40_000;
/** Characters of plan.md shown to the verifier. */
export const MAX_PLAN_CHARS = 24_000;
/** A file up to this size is shown whole. */
export const WHOLE_FILE_CHARS = 12_000;

const CONTEXT_LINES = 10;
// Floor after a definition: an unindented template literal can end the block early.
const MIN_AFTER_DEFINITION = 40;
const OCCURRENCE_CONTEXT = 40;

/** Lines to show (1-based, inclusive); `focus` lines survive truncation first. */
export interface ExcerptRange {
  start: number;
  end: number;
  focus: number[];
}

/**
 * Split into lines the way git numbers them, leaving no hidden line breaks.
 *
 * @param text - File content / 本文
 * @returns Lines without terminators / 改行を除いた行
 */
export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/[\r\u2028\u2029]/g, ' '));
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// String.raw throughout: in a plain literal `\b` is a backspace and `\s` is just "s".
const CONTROL = String.raw`(?!(?:if|for|while|switch|catch|return|await|function)\b)`;

function definitionPatterns(name: string): RegExp[] {
  const n = `${name}(?![\\w$])`;
  const modifiers = '(?:public|private|protected|static|override|readonly|async|get|set)';
  return [
    new RegExp(
      `^\\s*(?:(?:export|default|declare|pub(?:\\([^)]*\\))?|abstract|async)\\s+)*(?:function\\*?|class|interface|type|enum|const|let|var|fn|struct|trait|def|func|model)\\s+${n}`,
    ),
    new RegExp(
      `^\\s*(?:${modifiers}\\s+)*${CONTROL}${n}\\s*(?:<[^>]*>)?\\(.*\\)\\s*(?::[^{;]*)?\\{\\s*$`,
    ),
    new RegExp(`^\\s*(?:${modifiers}\\s+)+${n}\\s*(?:<[^>]*>)?\\(\\s*$`),
    new RegExp(`^\\s*${n}\\s*:\\s*(?:async\\s+)?(?:\\(|function\\b)`),
  ];
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Lines that define `name`.
 *
 * @param lines - File lines / 本文の行
 * @param name - Identifier / 識別子
 * @returns 1-based line numbers / 定義の行番号
 */
export function findDefinitionLines(lines: string[], name: string): number[] {
  const patterns = definitionPatterns(escapeRegExp(name));
  return lines.flatMap((l, i) => (patterns.some((re) => re.test(l)) ? [i + 1] : []));
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** First closing line back at the declaration's indent; the declaration itself if none. */
function blockEndLine(lines: string[], declLine: number): number {
  const decl = lines[declLine - 1]!;
  // A one-line declaration opens no block to look for.
  if (/[;}]\s*$/.test(decl)) return declLine;
  const indent = indentOf(decl);
  for (let i = declLine; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/^\s*[}\])]/.test(line) || indentOf(line) > indent) continue;
    if (/(?:[{([]|=>)\s*$/.test(line)) continue;
    return i + 1;
  }
  return declLine;
}

const clamp = (lines: string[], start: number, end: number, focus: number[]): ExcerptRange => ({
  start: Math.max(1, start),
  end: Math.min(lines.length, end),
  focus: focus.filter((n) => n >= 1 && n <= lines.length),
});

/**
 * The block around a definition.
 *
 * @param lines - File lines / 本文の行
 * @param defLine - Definition line / 定義の行
 * @returns Range from 10 lines before to the later of block end or 40 lines after / 範囲
 */
export function rangeAroundDefinition(lines: string[], defLine: number): ExcerptRange {
  const end = Math.max(blockEndLine(lines, defLine), defLine + MIN_AFTER_DEFINITION);
  return clamp(lines, defLine - CONTEXT_LINES, end, [defLine]);
}

const NAME_ANY = String.raw`[A-Za-z_$][\w$]*`;
const MODIFIERS = String.raw`(?:(?:export|default|declare|pub|abstract|async|public|private|protected|static)\s+)*`;
// Function-like declarations only: an inner `const x = ...` must not narrow the block.
const ENCLOSING_RE = [
  String.raw`^\s*${MODIFIERS}(?:function\*?|class|interface|type|enum|fn|struct|trait|def|func|model)\s+${NAME_ANY}`,
  String.raw`^(?:export\s+)?(?:const|let|var)\s+${NAME_ANY}`,
  String.raw`^\s*(?:const|let|var)\s+${NAME_ANY}.*(?:=>\s*\{|=\s*(?:async\s*)?\()\s*$`,
  String.raw`^\s*${MODIFIERS}${CONTROL}${NAME_ANY}\s*(?:<[^>]*>)?\(.*\)\s*(?::[^{;]*)?\{\s*$`,
  String.raw`^\s*(?:(?:public|private|protected|static|async)\s+)+${NAME_ANY}\s*\(\s*$`,
].map((source) => new RegExp(source));

/**
 * The enclosing declaration of the cited lines, with 10 lines on both sides.
 *
 * @param lines - File lines / 本文の行
 * @param from - First cited line / 開始行
 * @param to - Last cited line / 終了行
 * @returns Range, clamped to the file / 範囲
 */
export function rangeAroundLines(lines: string[], from: number, to: number): ExcerptRange {
  const first = Math.min(from, lines.length);
  let start = first;
  let end = Math.min(to, lines.length);
  for (let n = first; n >= 1; n--) {
    if (!ENCLOSING_RE.some((re) => re.test(lines[n - 1]!))) continue;
    const blockEnd = blockEndLine(lines, n);
    if (blockEnd > n && blockEnd >= first) {
      start = n;
      end = Math.max(end, blockEnd);
      break;
    }
  }
  return clamp(lines, start - CONTEXT_LINES, end + CONTEXT_LINES, [first]);
}

/**
 * Surroundings of the first two uses of any of the names.
 *
 * @param lines - File lines / 本文の行
 * @param names - Identifiers / 識別子
 * @returns Up to two ranges of ±40 lines / 最大2範囲
 */
export function rangesAroundOccurrences(lines: string[], names: string[]): ExcerptRange[] {
  const patterns = names.map((n) => new RegExp(`(?<![\\w$])${escapeRegExp(n)}(?![\\w$])`));
  const hits = lines.flatMap((l, i) => (patterns.some((re) => re.test(l)) ? [i + 1] : []));
  return hits
    .slice(0, 2)
    .map((n) => clamp(lines, n - OCCURRENCE_CONTEXT, n + OCCURRENCE_CONTEXT, [n]));
}

/**
 * Share a budget evenly; what small items leave goes to the larger ones.
 *
 * @param sizes - Wanted characters per item / 各項目の必要量
 * @param total - Budget / 全体の上限
 * @returns Granted characters, same order / 割当
 */
export function allocateBudgets(sizes: number[], total: number): number[] {
  const granted = new Array<number>(sizes.length).fill(0);
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a]! - sizes[b]!);
  let remaining = total;
  order.forEach((index, rank) => {
    granted[index] = Math.min(sizes[index]!, Math.floor(remaining / (order.length - rank)));
    remaining -= granted[index]!;
  });
  return granted;
}

const numberedLine = (lines: string[], n: number) => `${n}| ${lines[n - 1]}`;

/**
 * Characters the range needs when nothing is cut.
 *
 * @param lines - File lines / 本文の行
 * @param range - Range / 範囲
 * @returns Length of the full rendering / 全量の文字数
 */
export function renderedSize(lines: string[], range: ExcerptRange): number {
  let size = -1;
  for (let n = range.start; n <= range.end; n++) size += numberedLine(lines, n).length + 1;
  return Math.max(0, size);
}

/** Pick lines outward from the focus (3 below per 1 above) until the budget is spent. */
function selectLines(lines: string[], range: ExcerptRange, budget: number): Set<number> {
  const chosen = new Set<number>();
  let used = -1;
  const take = (n: number): boolean => {
    if (n < range.start || n > range.end || chosen.has(n)) return true;
    const cost = numberedLine(lines, n).length + 1;
    if (used + cost > budget) return false;
    used += cost;
    chosen.add(n);
    return true;
  };
  const focus = range.focus.length > 0 ? range.focus : [range.start];
  if (!focus.every(take)) return chosen;
  const cursors = focus.map((n) => ({ up: n - 1, down: n + 1 }));
  while (cursors.some((c) => c.up >= range.start || c.down <= range.end)) {
    for (const c of cursors) {
      for (let k = 0; k < 3; k++) if (!take(c.down++)) return chosen;
      if (!take(c.up--)) return chosen;
    }
  }
  return chosen;
}

/**
 * Render the range with line numbers, naming every omitted span.
 *
 * @param lines - File lines / 本文の行
 * @param range - Range / 範囲
 * @param budget - Characters of the whole output, markers included / 出力全体の上限
 * @returns Numbered text / 行番号付きの本文
 */
export function renderRange(lines: string[], range: ExcerptRange, budget: number): string {
  // Markers are output too: shrink the share given to code until the whole fits.
  let share = budget;
  for (;;) {
    const out = renderSelection(lines, range, share);
    if (out.length <= budget) return out;
    if (share <= 0) return out.slice(0, budget);
    share = Math.max(0, share - (out.length - budget));
  }
}

/** Render with `budget` characters of code lines, plus the omission markers. */
function renderSelection(lines: string[], range: ExcerptRange, budget: number): string {
  const chosen = selectLines(lines, range, budget);
  // One line longer than the budget (minified file): show its head.
  const clipped = chosen.size === 0 ? (range.focus[0] ?? range.start) : 0;
  const out: string[] = [];
  let gapStart = 0;
  const closeGap = (next: number) => {
    if (gapStart) out.push(`…[省略: L${gapStart}–${next - 1} は文字数制限で表示していません]`);
    gapStart = 0;
  };
  for (let n = range.start; n <= range.end; n++) {
    if (!chosen.has(n) && n !== clipped) {
      gapStart ||= n;
      continue;
    }
    closeGap(n);
    out.push(
      n === clipped
        ? `${numberedLine(lines, n).slice(0, budget)} …[省略: 行の途中まで]`
        : numberedLine(lines, n),
    );
  }
  closeGap(range.end + 1);
  return out.join('\n');
}

const PLAN_CUT = '\n…[省略: この節は文字数制限で途中までしか表示していません]\n';

/** Head of the text plus the omission marker, never longer than `budget`. */
const cutTo = (text: string, budget: number) =>
  `${text.slice(0, Math.max(0, budget - PLAN_CUT.length))}${PLAN_CUT}`.slice(0, budget);

/**
 * Cut plan.md to the budget, keeping the head of every `## ` section.
 *
 * @param plan - plan.md content / 計画本文
 * @param max - Character budget, omission markers included / 省略表記を含む上限
 * @returns Plan text, or the no-plan marker / 計画本文
 */
export function truncatePlan(plan: string, max: number = MAX_PLAN_CHARS): string {
  if (!plan.trim()) return '(計画なし)';
  if (plan.length <= max) return plan;
  const sections = plan.split(/^(?=## )/m);
  // Too many sections to mark each one: keep the head of the whole plan instead.
  if (max / sections.length < 2 * PLAN_CUT.length) return cutTo(plan, max);
  const budgets = allocateBudgets(
    sections.map((s) => s.length),
    max,
  );
  return sections.map((s, i) => (s.length <= budgets[i]! ? s : cutTo(s, budgets[i]!))).join('');
}
