/**
 * schema-citation-only
 *
 * Decides whether every Prisma schema mention in a plan.md without a declaration
 * is a line-numbered citation outside its changed-files sections, and exposes
 * the text of those sections.
 * Not responsible for finding schema paths — the caller reads them; this only
 * says when they may be ignored.
 */
import { PLAN_FILES_SECTION_HEADINGS } from './plan-declared-files';

// NOTE: Glob characters are included so `prisma/schema/*.prisma` counts as an
// appearance without a line number.
const APPEARANCE_RE =
  /prisma[/\\]+schema[/\\]+(?:[\w.@*?{},-]+[/\\]+)*[\w.@*?{},-]+\.prisma(?!\w)(:\d+)?/gi;

/** Any schema wording; the generated `schema.desktop` is excluded. */
const MENTION_RE = /\.prisma(?!\w)|prisma[/\\]+schema(?![\w.])/i;

// NOTE: Extensions are listed so that `e.g.` or `prisma.task` is not a file.
const FILE_RE =
  /[\w*}]\.(?:ts|tsx|js|jsx|cjs|mjs|json|md|prisma|rs|css|yml|yaml|toml|sh|ps1|bat|html|sql|py|dart|arb|svg|txt)(?!\w)/i;

const NEW_FILES_HEADING_RE =
  /^(?:新規作成|(?:新規(?:作成)?|追加)(?:する)?の?(?:ファイル|パス)(?:一覧)?)(?:\s*[（(][^（）()]*[）)])?$/;
const NON_OPENING_HEADING_RE = /(非対象|対象外|やらない|触らない|変更しない)/;

/** Wording that, beside a citation in one table row, reads as a change to it. */
const CHANGE_RE =
  /変更|変え|追加|修正|削除|新規|作成|移動|改名|分割|置換|置き換|更新|書き換|差し替|直す|直し|足す|足し|加え|増や|拡張/;

// NOTE: CommonMark allows up to 3 leading spaces on headings and fences.
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*)$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A fence on a list-marker line or indented further: its extent needs list context. */
const NESTED_FENCE_RE = /^(?: {4,}|\s*\t|\s*(?:[-*+]|\d+[.)])\s+)\s*(?:`{3,}|~{3,})/;

function opensSection(rawTitle: string): boolean {
  const title = rawTitle
    .replace(/\s+#+\s*$/, '')
    .replace(/[*_~`]/g, '')
    .trim()
    .replace(/^(?:\d+(?:\.\d+)*[.)]?)\s*/, '');
  if (NON_OPENING_HEADING_RE.test(title)) return false;
  return (
    NEW_FILES_HEADING_RE.test(title) || PLAN_FILES_SECTION_HEADINGS.some((h) => title.includes(h))
  );
}

/**
 * Lines of every changed-files / new-files section, heading lines included;
 * null when the code blocks cannot be delimited reliably.
 */
function sectionLines(lines: string[]): string[] | null {
  const found: string[] = [];
  // The opening marker; only the same character, at least as long, closes it.
  let open = '';
  let level = 0;
  for (const line of lines) {
    const fence = FENCE_RE.exec(line);
    if (open) {
      if (fence && fence[1].startsWith(open) && !fence[2].trim()) open = '';
    } else if (fence && !(fence[1].startsWith('`') && fence[2].includes('`'))) {
      open = fence[1];
    } else if (NESTED_FENCE_RE.test(line)) {
      return null;
    }
    const heading = open ? null : HEADING_RE.exec(line);
    if (heading) {
      if (heading[1].length <= level) level = 0;
      if (!level && opensSection(heading[2])) level = heading[1].length;
    }
    if (level) found.push(line);
  }
  // An unclosed block would have hidden every heading after it.
  return open ? null : found;
}

/**
 * Text of the plan's changed-files / new-files sections, heading lines included.
 *
 * @param content - plan.md text. / plan.md の内容
 * @returns The sections, '' when there is none, or null when they cannot be
 *   delimited. / 節の本文(無ければ空、区切れなければ null)
 */
export function readChangedSections(content: string): string | null {
  return sectionLines(content.split(/\r?\n/))?.join('\n') ?? null;
}

/** Whether, for any citation in a table row, another cell describes a change. */
function describesChangeBesideCitation(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return false;
  const cells = trimmed.split('|');
  // NOTE: Only the citing cell itself is skipped. A change cell that cites too is
  // still "another cell" for the row's other citations.
  return cells.some(
    (cited, i) =>
      cited.match(APPEARANCE_RE) !== null &&
      cells.some((cell, j) => j !== i && CHANGE_RE.test(cell)),
  );
}

/**
 * Whether the plan's schema mentions are citations only. All must hold: a
 * changed-files or new-files section names a file; every schema file appearance
 * carries a line number; those sections say nothing about the schema; and no
 * table row with a citation describes a change in another cell. A plan whose
 * code fences are unclosed or nested in a list is never exempted.
 *
 * NOTE: Wording such as 「変更しない」 never exempts an appearance — only the
 * line-number form does.
 *
 * @param content - plan.md text. / plan.md の内容
 * @returns true only when all conditions hold. / 全条件を満たすときだけ true
 */
export function isCitationOnlySchemaMention(content: string): boolean {
  const appearances = [...content.matchAll(APPEARANCE_RE)];
  if (appearances.length === 0 || appearances.some((m) => !m[1])) return false;
  const lines = content.split(/\r?\n/);
  const section = sectionLines(lines);
  if (!section?.some((line) => FILE_RE.test(line))) return false;
  if (section.some((line) => MENTION_RE.test(line))) return false;
  return !lines.some(describesChangeBesideCitation);
}
