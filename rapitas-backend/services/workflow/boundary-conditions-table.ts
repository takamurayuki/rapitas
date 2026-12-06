/**
 * boundary-conditions-table
 *
 * Reads the plan's `## 境界条件` table by column name so the implementer,
 * verifier and diff review can be pointed at its rows. Not responsible for
 * wording any prompt (boundary-conditions-guidance.ts does that).
 *
 * NOTE: Columns are resolved by name, not position — planners reorder them,
 * and `parseScenarioTable` (verify-round) reads cells[0..3] by position.
 */

/** Heading the planner writes and the readers look for. */
export const BOUNDARY_HEADING = '## 境界条件';

/** Column names, in the order the planner is asked to write them. */
export const BOUNDARY_COLUMNS = ['入力や状況', '期待する振る舞い', '確かめるテストの名前'] as const;

/** One row of the boundary table. */
export interface BoundaryRow {
  condition: string;
  expected: string;
  test: string;
}

/**
 * absent: no heading. invalid: heading but unreadable table.
 * not-applicable: nothing to test. ok: at least one row needs a test.
 */
export type BoundaryStatus = 'absent' | 'invalid' | 'not-applicable' | 'ok';

/** Result of reading a plan. */
export interface BoundaryConditions {
  status: BoundaryStatus;
  /** Rows that need a test. */
  rows: BoundaryRow[];
  /** Rows the planner marked 該当なし. */
  notApplicableRows: BoundaryRow[];
}

const norm = (s: string): string => s.normalize('NFKC').replace(/\s+/g, '');

const FULLWIDTH_BAR = '｜';
const isTableLine = (l: string): boolean => /^[|｜]/.test(l.trim());

// NOTE: The delimiter is decided per line by its first character. A fullwidth bar
// inside an ASCII-delimited row is cell content (e.g. a row testing that input),
// so it must not be rewritten to a delimiter.
const splitRow = (line: string): string[] => {
  const trimmed = line.trim();
  const bar = trimmed.startsWith(FULLWIDTH_BAR) ? FULLWIDTH_BAR : '|';
  const inner = trimmed.slice(1);
  const body = inner.endsWith(bar) ? inner.slice(0, -1) : inner;
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < body.length; i++) {
    // An escaped bar stays inside its cell.
    if (body[i] === '\\' && body[i + 1] === bar) {
      cur += bar;
      i++;
    } else if (body[i] === bar) {
      cells.push(cur.trim());
      cur = '';
    } else cur += body[i];
  }
  cells.push(cur.trim());
  return cells;
};

// NOTE: Only a whole cell counts as n/a, and only with a non-blank reason ("該当なし（理由）",
// spaces before the parenthesis allowed). A bare or empty-reason "該当なし", or prose that merely
// mentions the words, is a row that still needs a test.
// A section-wide "対象なし" is deliberately not accepted — every viewpoint gets its own row.
const NOT_APPLICABLE_CELL = /^該当なし\s*\(\s*[^\s)].*\)$/;
const stripMarkup = (s: string): string =>
  s
    .normalize('NFKC')
    .trim()
    .replace(/^[`*_>\s]+|[`*_\s]+$/g, '');

const result = (status: BoundaryStatus, rows: BoundaryRow[] = [], na: BoundaryRow[] = []) => ({
  status,
  rows,
  notApplicableRows: na,
});

// NOTE: Lines inside a ``` / ~~~ block (markers included) are blanked so an example heading or
// table in a fence is not read as structure. An unclosed fence runs to the end, as in Markdown.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const blankFencedLines = (lines: string[]): string[] => {
  let open: string | null = null;
  return lines.map((l) => {
    if (open === null) {
      const m = FENCE_OPEN.exec(l);
      if (!m) return l;
      open = m[1];
      return '';
    }
    const t = l.trim();
    if (t.length >= open.length && t.split('').every((c) => c === open![0])) open = null;
    return '';
  });
};

/**
 * Read the first `## 境界条件` (or `###`) table of a plan.
 *
 * @param plan - plan.md content, or null/undefined / plan.md の内容
 * @returns Status and rows; never throws / 状態と行（例外は投げない）
 */
export function parseBoundaryConditions(plan: string | null | undefined): BoundaryConditions {
  if (!plan) return result('absent');
  const lines = blankFencedLines(plan.split(/\r?\n/));
  const level = (l: string) => /^(#{1,3})\s/.exec(l.normalize('NFKC'))?.[1].length ?? 0;
  const start = lines.findIndex(
    (l) => level(l) > 0 && norm(l.replace(/^#+/, '')) === norm(BOUNDARY_HEADING.slice(2)),
  );
  if (start < 0) return result('absent');
  const startLevel = level(lines[start]);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const lv = level(lines[i]);
    if (lv > 0 && lv <= startLevel) {
      end = i;
      break;
    }
  }
  const section = lines.slice(start + 1, end);
  const t = section.findIndex(isTableLine);
  if (t < 0) {
    return result('invalid');
  }
  const header = splitRow(section[t]).map(norm);
  const idx = BOUNDARY_COLUMNS.map((c) => header.indexOf(norm(c)));
  if (idx.some((i) => i < 0)) return result('invalid');
  const rows: BoundaryRow[] = [];
  const na: BoundaryRow[] = [];
  for (let i = t + 1; i < section.length && isTableLine(section[i]); i++) {
    const cells = splitRow(section[i]);
    if (cells.every((c) => /^:?-*:?$/.test(c))) continue; // separator row
    const row = {
      condition: cells[idx[0]] ?? '',
      expected: cells[idx[1]] ?? '',
      test: cells[idx[2]] ?? '',
    };
    if (!row.condition && !row.expected && !row.test) continue;
    (NOT_APPLICABLE_CELL.test(stripMarkup(row.expected)) ? na : rows).push(row);
  }
  if (rows.length > 0) return result('ok', rows, na);
  return na.length > 0 ? result('not-applicable', [], na) : result('invalid');
}
