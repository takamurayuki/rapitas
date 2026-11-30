/**
 * table-column-align
 *
 * Rehype plugin that aligns each table column by its majority (2026-11-29):
 * when more than half of a column's body cells hold only an icon (a check, a
 * warning sign), every cell of that column — header included — is marked to be
 * centred; otherwise the whole column stays left-aligned, icons included.
 * A single cell cannot know its column, so the decision is made on the tree.
 * Not responsible for rendering; the td/th overrides read the mark.
 */
import { isIconOnlyText } from './emoji-to-lucide';

/** Attribute the td/th overrides read. */
export const COLUMN_CENTER_ATTR = 'data-col-center';

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const elements = (node: HastNode | undefined, tag?: string): HastNode[] =>
  (node?.children ?? []).filter(
    (c) => c.type === 'element' && (tag === undefined || c.tagName === tag),
  );

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

/** Cells of each row of a section (thead / tbody), in column order. */
function rowsOf(section: HastNode | undefined): HastNode[][] {
  return elements(section, 'tr').map((tr) =>
    elements(tr).filter((c) => c.tagName === 'td' || c.tagName === 'th'),
  );
}

/**
 * Indexes of the columns whose body cells are mostly icon-only.
 *
 * @param bodyRows - Body rows, each a list of cell texts / 本文の行ごとの欄の文字
 * @returns Column indexes to centre / 真ん中に揃える列の番号
 */
export function centredColumns(bodyRows: string[][]): Set<number> {
  const width = Math.max(0, ...bodyRows.map((r) => r.length));
  const out = new Set<number>();
  for (let col = 0; col < width; col++) {
    const cells = bodyRows.map((r) => r[col]).filter((c) => c !== undefined);
    const icons = cells.filter(isIconOnlyText).length;
    // Strict majority: a tie stays left-aligned like the rest of the table.
    if (cells.length > 0 && icons * 2 > cells.length) out.add(col);
  }
  return out;
}

function visitTables(node: HastNode): void {
  for (const child of elements(node)) {
    if (child.tagName === 'table') markTable(child);
    else visitTables(child);
  }
}

function markTable(table: HastNode): void {
  const head = rowsOf(elements(table, 'thead')[0]);
  const body = rowsOf(elements(table, 'tbody')[0]);
  const centred = centredColumns(body.map((row) => row.map(textOf)));
  if (centred.size === 0) return;
  for (const row of [...head, ...body]) {
    row.forEach((cell, col) => {
      if (!centred.has(col)) return;
      cell.properties = { ...cell.properties, [COLUMN_CENTER_ATTR]: 'true' };
    });
  }
}

/** Rehype plugin: mark the cells of icon-majority columns. */
export function rehypeTableColumnAlign() {
  return (tree: HastNode) => visitTables(tree);
}

/**
 * Whether a td/th override's props carry the centre mark.
 *
 * @param props - Props react-markdown passes to the cell / 欄に渡された props
 * @returns True when the column is centred / 列を真ん中に揃えるなら true
 */
export function isCentredColumnCell(props: Record<string, unknown>): boolean {
  return props[COLUMN_CENTER_ATTR] === 'true' || props[COLUMN_CENTER_ATTR] === true;
}
