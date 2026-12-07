/**
 * entry-point-table
 *
 * Reads the plan's `## 本番の入口` table (component / production entry point /
 * test name) by column name, so the implementer, verifier and diff review can be
 * pointed at its rows. Not responsible for wording any prompt (entry-point-guidance.ts).
 *
 * NOTE: Same shape as boundary-conditions-table.ts, kept as a separate copy so the
 * existing module and the tests that mock it stay untouched.
 */

/** Heading the planner writes and the readers look for. */
export const ENTRY_POINT_HEADING = '## 本番の入口';

/** Column names, in the order the planner is asked to write them. */
export const ENTRY_POINT_COLUMNS = ['部品', '本番の入口', '確かめるテストの名前'] as const;

/** One row of the entry-point table. */
export interface EntryPointRow {
  component: string;
  entry: string;
  test: string;
}

/**
 * absent: no heading. invalid: heading but unreadable table.
 * not-applicable: no component to wire. ok: at least one row needs a test.
 */
export type EntryPointStatus = 'absent' | 'invalid' | 'not-applicable' | 'ok';

/** Result of reading a plan. */
export interface EntryPoints {
  status: EntryPointStatus;
  /** Rows that need an entry-point test. */
  rows: EntryPointRow[];
  /** Rows the planner marked 該当なし. */
  notApplicableRows: EntryPointRow[];
}

const norm = (s: string): string => s.normalize('NFKC').replace(/\s+/g, '');
const FULLWIDTH_BAR = '｜';
const isTableLine = (l: string): boolean => /^[|｜]/.test(l.trim());

// NOTE: The delimiter is decided per line by its first character; a fullwidth bar inside an
// ASCII-delimited row is cell content.
const splitRow = (line: string): string[] => {
  const trimmed = line.trim();
  const bar = trimmed.startsWith(FULLWIDTH_BAR) ? FULLWIDTH_BAR : '|';
  const inner = trimmed.slice(1);
  const body = inner.endsWith(bar) ? inner.slice(0, -1) : inner;
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < body.length; i++) {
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

// NOTE: Only a whole cell with a non-blank reason counts as n/a; a bare "該当なし" still needs a test.
const NOT_APPLICABLE_CELL = /^該当なし\s*\(\s*[^\s)].*\)$/;
const stripMarkup = (s: string): string =>
  s
    .normalize('NFKC')
    .trim()
    .replace(/^[`*_>\s]+|[`*_\s]+$/g, '');

const result = (
  status: EntryPointStatus,
  rows: EntryPointRow[] = [],
  na: EntryPointRow[] = [],
) => ({
  status,
  rows,
  notApplicableRows: na,
});

// NOTE: Fenced lines are blanked so an example table in a code block is not read as structure.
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
 * Read the first `## 本番の入口` (or `###`) table of a plan.
 *
 * @param plan - plan.md content, or null/undefined / plan.md の内容
 * @returns Status and rows; never throws / 状態と行（例外は投げない）
 */
export function parseEntryPoints(plan: string | null | undefined): EntryPoints {
  if (!plan) return result('absent');
  const lines = blankFencedLines(plan.split(/\r?\n/));
  const level = (l: string) => /^(#{1,3})\s/.exec(l.normalize('NFKC'))?.[1].length ?? 0;
  const start = lines.findIndex(
    (l) => level(l) > 0 && norm(l.replace(/^#+/, '')) === norm(ENTRY_POINT_HEADING.slice(2)),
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
  if (t < 0) return result('invalid');
  const header = splitRow(section[t]).map(norm);
  const idx = ENTRY_POINT_COLUMNS.map((c) => header.indexOf(norm(c)));
  if (idx.some((i) => i < 0)) return result('invalid');
  const rows: EntryPointRow[] = [];
  const na: EntryPointRow[] = [];
  for (let i = t + 1; i < section.length && isTableLine(section[i]); i++) {
    const cells = splitRow(section[i]);
    if (cells.every((c) => /^:?-*:?$/.test(c))) continue; // separator row
    const row = {
      component: cells[idx[0]] ?? '',
      entry: cells[idx[1]] ?? '',
      test: cells[idx[2]] ?? '',
    };
    if (!row.component && !row.entry && !row.test) continue;
    (NOT_APPLICABLE_CELL.test(stripMarkup(row.entry)) ? na : rows).push(row);
  }
  if (rows.length > 0) return result('ok', rows, na);
  return na.length > 0 ? result('not-applicable', [], na) : result('invalid');
}
