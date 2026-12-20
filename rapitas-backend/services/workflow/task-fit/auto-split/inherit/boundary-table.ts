/**
 * boundary-table
 *
 * Reads the parent's `## 境界の表` and builds what a child of a split inherits
 * (#1936): the chosen rows as a table, and one criterion that pins every row
 * with a test. Pure; which rows concern a child is decided by the split plan's
 * `boundaryRows`, never guessed from the parent's prose.
 */

/** The criterion a child carries when it inherited rows. */
export const BOUNDARY_TABLE_CRITERION = '境界の表の各行をテストで固定する';

// NOTE: Also matches the heading this module writes (`境界の表（元のタスク #N から引き継ぎ）`),
// so a child that is split again passes its inherited rows on.
const HEADING = /^#{1,6}\s+境界の表(?:（[^）\n]*）)?\s*$/;
const ANY_HEADING = /^#{1,6}\s/;
// CommonMark: up to 3 spaces of indent, a run of 3+ backticks or tildes opens; only a run of the
// same character, at least as long and followed by nothing else, closes.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const isRow = (line: string) => line.trimStart().startsWith('|');

/** One purpose's row numbers, or one list per merged purpose. */
export type BoundarySpec = number[] | number[][];

/** What a child inherits from the parent's boundary table. */
export interface BoundaryInheritance {
  /** The markdown section to put in the child's description / 子の本文の節 */
  section: string;
  /** Requested entries that named no row; recorded, never silently lost / 無視した指定 */
  dropped: unknown[];
}

interface ParsedTable {
  header: string;
  separator: string;
  rows: string[];
}

/** Per line: whether it is a fence line or sits inside a code fence. */
function fencedLines(lines: string[]): boolean[] {
  let open: string | null = null;
  return lines.map((line) => {
    if (open === null) {
      const m = FENCE_OPEN.exec(line);
      // A backtick fence's info string cannot contain a backtick.
      if (!m || (m[1][0] === '`' && line.slice(m[0].length).includes('`'))) return false;
      open = m[1];
      return true;
    }
    const m = FENCE_CLOSE.exec(line);
    if (m && m[1][0] === open[0] && m[1].length >= open.length) open = null;
    return true;
  });
}

// NOTE: Rows are kept as raw lines. Counting lines needs no cell parsing, so a
// full-width pipe or an escaped `\|` inside a cell cannot shift a row number.
function readTable(body: string): ParsedTable | null {
  const lines = body.split(/\r?\n/);
  const fenced = fencedLines(lines);
  const at = lines.findIndex((line, i) => !fenced[i] && HEADING.test(line.trim()));
  if (at < 0) return null;
  const table: string[] = [];
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i];
    if (fenced[i]) {
      if (table.length > 0) break;
      continue;
    }
    if (isRow(line)) table.push(line.trim());
    else if (table.length > 0 || ANY_HEADING.test(line)) break;
  }
  const [header, separator, ...rows] = table;
  if (!header || !separator || rows.length === 0) return null;
  return { header, separator, rows };
}

/** Rows to copy (0-based, in table order) and the requests that named none. */
function chooseRows(count: number, requested: unknown): { picked: number[]; dropped: unknown[] } {
  const all = Array.from({ length: count }, (_, i) => i);
  if (!Array.isArray(requested) || requested.length === 0) return { picked: all, dropped: [] };
  const valid = new Set<number>();
  const dropped: unknown[] = [];
  for (const n of requested) {
    if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= count) valid.add(n - 1);
    else dropped.push(n);
  }
  // Copying more than asked is safer than copying nothing.
  return { picked: valid.size > 0 ? [...valid].sort((a, b) => a - b) : all, dropped };
}

/**
 * `requested` is one spec (`number[]`) or a list of specs, one per merged purpose
 * (`number[][]`). Each spec is resolved on its own, so a purpose whose numbers all
 * miss the table still means "every row" after merging; the results are united.
 */
function chooseSets(count: number, requested: unknown): { picked: number[]; dropped: unknown[] } {
  if (!Array.isArray(requested) || requested.length === 0 || !requested.every(Array.isArray))
    return chooseRows(count, requested);
  const picked = new Set<number>();
  const dropped: unknown[] = [];
  for (const spec of requested) {
    const one = chooseRows(count, spec);
    one.picked.forEach((i) => picked.add(i));
    dropped.push(...one.dropped);
  }
  return { picked: [...picked].sort((a, b) => a - b), dropped };
}

/**
 * The boundary-table rows a child inherits from its parent.
 *
 * @param taskId - The parent task / 親のタスク
 * @param body - The parent's description / 親の本文
 * @param requested - `boundaryRows` of the split plan: 1-based data rows; anything but a non-empty array of valid numbers copies every row / 引き継ぐ行番号
 * @returns The section and the dropped entries; null when the parent has no readable table / 節と無視した指定
 */
export function inheritBoundaryTable(
  taskId: number,
  body: string | null | undefined,
  requested?: unknown,
): BoundaryInheritance | null {
  try {
    if (typeof body !== 'string' || body.length === 0) return null;
    const table = readTable(body);
    if (!table) return null;
    const { picked, dropped } = chooseSets(table.rows.length, requested);
    const section = [
      `## 境界の表（元のタスク #${taskId} から引き継ぎ）`,
      table.header,
      table.separator,
      ...picked.map((i) => table.rows[i]),
    ].join('\n');
    return { section, dropped };
  } catch {
    // A table that cannot be read must never block the split.
    return null;
  }
}

/**
 * The criteria with the boundary-table criterion added once when rows were inherited.
 *
 * @param criteria - A child's criteria / 子の完了条件
 * @param body - The parent's description / 親の本文
 * @param part - The child's part, for its boundaryRows / 子の部
 * @returns The criteria / 完了条件
 */
export function withBoundaryCriterion(
  criteria: string[],
  body: string | null | undefined,
  part: { boundaryRows?: BoundarySpec },
): string[] {
  if (
    !inheritBoundaryTable(0, body, part.boundaryRows) ||
    criteria.some((c) => c.includes(BOUNDARY_TABLE_CRITERION))
  )
    return criteria;
  return [...criteria, BOUNDARY_TABLE_CRITERION];
}

/**
 * The requested rows that named no row, per follow-up, for the split's record.
 *
 * @param body - The parent's description / 親の本文
 * @param parts - The follow-up parts, in filing order / 後続の部
 * @returns One entry per follow-up that had dropped entries (part number counts the kept part as 1) / 無視した指定
 */
export function droppedBoundaryRows(
  body: string | null | undefined,
  parts: Array<{ boundaryRows?: BoundarySpec }>,
): { part: number; rows: unknown[] }[] {
  return parts.flatMap((p, i) => {
    const dropped = inheritBoundaryTable(0, body, p.boundaryRows)?.dropped ?? [];
    return dropped.length > 0 ? [{ part: i + 2, rows: dropped }] : [];
  });
}

/**
 * The `acceptanceCriteria` column value for a child that is not filed through
 * the task service (E6): the criteria with the boundary criterion, as the JSON
 * string the column stores.
 *
 * @param criteria - The child's own criteria / 子の完了条件
 * @param body - The parent's description / 親の本文
 * @returns The field to spread into `task.create` data; empty when the parent has no table / 追加する欄
 */
export function boundaryCriteriaField(
  criteria: string[],
  body: string | null | undefined,
): { acceptanceCriteria?: string } {
  if (!inheritBoundaryTable(0, body)) return {};
  return { acceptanceCriteria: JSON.stringify(withBoundaryCriterion(criteria, body, {})) };
}
