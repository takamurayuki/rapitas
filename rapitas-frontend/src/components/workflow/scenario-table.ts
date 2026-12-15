/**
 * scenario-table
 *
 * Reads verify.md's `## 場面の表` (one row per acceptance criterion × check
 * scenario) so the viewer can show it as a criterion × scenario grid. Pure;
 * the heading in verify.md itself is never renamed, because the backend
 * (verify-round.ts) parses it.
 */

/** Verdict of one scenario. */
export type ScenarioVerdict = 'pass' | 'fail' | 'na' | 'unknown';

/** One row of the scenario table. */
export interface ScenarioRow {
  /** Acceptance criterion id, e.g. "AC1". */
  criterion: string;
  /** Scenario key, e.g. "main", "boundary". */
  perspective: string;
  file: string;
  verdict: ScenarioVerdict;
  reason: string;
}

/** The document split around the scenario section. */
export interface ScenarioSection {
  /** Markdown before the section heading. */
  before: string;
  /** Prose between the heading and the table. */
  intro: string;
  /** The original table, for the "show details" view. */
  tableMarkdown: string;
  rows: ScenarioRow[];
  /** Markdown after the table (rest of the section and the document). */
  after: string;
}

const HEADING_RE = /^#{2,3}\s*場面の表/;
const NEXT_SECTION_RE = /^#{1,2}\s/;
const ID_RE = /^(AC\d+)-([A-Za-z_]+)$/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

const stripCode = (s: string) => s.replace(/^`+|`+$/g, '').trim();

function readVerdict(mark: string): ScenarioVerdict {
  if (/✅|✓|✔/.test(mark)) return 'pass';
  if (/❌|×|✗|✘/.test(mark)) return 'fail';
  if (/➖|^[-—–]$/.test(mark)) return 'na';
  return 'unknown';
}

/**
 * Split a verify.md around its scenario table and read the rows.
 *
 * @param md - verify.md content / verify.md の本文
 * @returns The split document, or null when the section or its table cannot be read. / 読めなければ null
 */
export function splitScenarioSection(md: string): ScenarioSection | null {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => HEADING_RE.test(l.trim()));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && NEXT_SECTION_RE.test(l));
  if (end < 0) end = lines.length;

  const tableStart = lines.findIndex((l, i) => i > start && i < end && l.trim().startsWith('|'));
  if (tableStart < 0) return null;
  let tableEnd = tableStart;
  while (tableEnd < end && lines[tableEnd].trim().startsWith('|')) tableEnd++;

  const [header, , ...body] = lines.slice(tableStart, tableEnd);
  const names = cells(header);
  const col = (name: string) => names.indexOf(name);
  const [iId, iFile, iVerdict, iReason] = ['場面ID', '対象ファイル', '判定', '根拠'].map(col);
  if (iId < 0 || iVerdict < 0) return null;

  const rows: ScenarioRow[] = [];
  for (const line of body) {
    const c = cells(line);
    const id = ID_RE.exec(stripCode(c[iId] ?? ''));
    if (!id) return null;
    rows.push({
      criterion: id[1],
      perspective: id[2],
      file: iFile >= 0 ? stripCode(c[iFile] ?? '') : '',
      verdict: readVerdict(c[iVerdict] ?? ''),
      reason: iReason >= 0 ? (c[iReason] ?? '') : '',
    });
  }
  if (rows.length === 0) return null;

  return {
    before: lines.slice(0, start).join('\n'),
    intro: lines
      .slice(start + 1, tableStart)
      .join('\n')
      .trim(),
    tableMarkdown: lines.slice(tableStart, tableEnd).join('\n'),
    rows,
    after: lines.slice(tableEnd).join('\n'),
  };
}

/**
 * The document with the scenario heading renamed to the shown title, for the
 * table of contents; unchanged when the table cannot be read (shown as is).
 *
 * @param md - verify.md content / verify.md の本文
 * @param title - Title shown for the section / 表示する見出し
 * @returns Markdown whose heading matches what is rendered / 表示と同じ見出しの本文
 */
export function withScenarioTitle(md: string, title: string): string {
  if (!splitScenarioSection(md)) return md;
  return md.replace(/^#{2,3}\s*場面の表.*$/m, `## ${title}`);
}
