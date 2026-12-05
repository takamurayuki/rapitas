/**
 * table-cell-escape
 *
 * Escapes the pipes in an already-written GFM table cell so none of them reads
 * as a column break. Backslashes must NOT be doubled across the whole cell
 * here: text nodes arrive with their backslashes and marks already escaped
 * (html-to-markdown), and doubling them again would corrupt the note.
 */

/**
 * Put an odd number of backslashes before every pipe in a cell. Code spans,
 * hrefs and alt texts arrive raw, so the run already there decides how many to add.
 *
 * @param cell - One cell's Markdown / セル1個分の Markdown
 * @returns The cell with every pipe escaped / すべてのパイプをエスケープしたセル
 */
export function escapeTableCellPipes(cell: string): string {
  const parts = cell.split('|');
  return parts
    .map((part, i) => {
      if (i === parts.length - 1) return part;
      // Counted by hand, not by regex: a trailing-run regex backtracks polynomially.
      let slashes = 0;
      while (part[part.length - 1 - slashes] === '\\') slashes += 1;
      // An odd run needs two more to stay odd; an even run needs one.
      return part + (slashes % 2 === 0 ? '\\' : '\\\\');
    })
    .join('|');
}
