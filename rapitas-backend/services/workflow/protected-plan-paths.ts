/**
 * protected-plan-paths
 *
 * Finds the protected paths (the list in .claude/CLAUDE.md, plus prisma/schema/)
 * that a plan.md says it will change: its declaration fence when that lists
 * files, otherwise its prose, where every doubtful form counts as a change.
 * Pure functions only — recording and notifying live in plan-human-hold.
 */
import { isSchemaFilePath } from '../agents/verification/schema-change-gate';
import { PLAN_FILES_SECTION_HEADINGS } from './plan-declared-files';
import { parsePlanDeclaration } from './plan-deviation/declaration-parser';

/** Directories protected as a whole. */
const DIR_RE =
  /(^|\/)(services\/agents\/verification|\.github\/workflows|\.husky|prisma\/schema)(\/|$)/;

/** Name prefixes protected inside a directory. */
const PREFIX_RE =
  /(^|\/)(services\/workflow\/(completion-gate|phase-output-validator|verify-self-repair|phase-critic)|scripts\/(pre-commit-check|auto-fix-commit|primary-guard-hook))/;

/** What a glob or parent directory is compared against. */
const TARGETS = [
  'services/agents/verification/',
  '.github/workflows/',
  '.husky/',
  'prisma/schema/',
  'services/workflow/completion-gate',
  'services/workflow/phase-output-validator',
  'services/workflow/verify-self-repair',
  'services/workflow/phase-critic',
  'scripts/pre-commit-check',
  'scripts/auto-fix-commit',
  'scripts/primary-guard-hook',
];

/** Path-like run, with or without backticks around it; Japanese text ends it. */
const TOKEN = String.raw`(?:[\w.@\-/\\*]|\{[\w.@\-/*,]*\})+(?::\d+(?::\d+)?)?`;
const ATOM = '`?' + TOKEN + '`?';
const LIST = `${ATOM}(?:\\s*(?:、|，|・|と|および|及び)\\s*${ATOM})*`;
const TOKEN_RE = new RegExp(TOKEN, 'g');

/** "Not changed", in plain and polite forms. */
const NEG =
  '(?:触れ(?:ない|ません|て(?:い)?(?:ない|ません))' +
  '|触(?:らない|りません|っていない|っていません)' +
  '|(?:変更|編集)(?:は|を)?(?:し(?:ない|ません|ていない|ていません)|行(?:わない|いません)|なし|ない|ありません)' +
  '|非対象|(?:変更)?対象外)';

/** Endings that keep the meaning; anything else (が, わけではない, …) voids it. */
const TAIL = String.raw`(?:\s*(?:です|でした|とする|とします|にします|となります|こと|でください|予定|方針|（保護パス）|。|．))*`;

/** Particle and adverbs allowed between a path and its predicate. */
const LEAD =
  String.raw`(?:[（(](?:保護パス|参照のみ)[）)])?\s*` +
  String.raw`(?:には|については|に関しては|は|も|を|(?:への|の|に)(?=(?:変更|編集)(?:は|を)?(?:し|行|な|あり)))?\s*[、,]?\s*` +
  String.raw`(?:(?:今回|本タスク|このタスク)(?:では|は)[、,]?\s*)?(?:保護パス(?:のため|なので)[、,]?\s*)?(?:一切|いっさい)?\s*`;

/** `<paths> は触れない` / `<paths>（変更しない）` ending the line: only those paths are untouched. */
const PREDICATE_RES = [
  new RegExp(`(${LIST})\\s*${LEAD}${NEG}${TAIL}\\s*$`),
  new RegExp(`(${LIST})\\s*[（(](?:一切)?${NEG}${TAIL}[）)]${TAIL}\\s*$`),
];

/** A whole line of the form `非対象: <paths>`. */
const LABEL_RE = new RegExp(
  String.raw`^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?(?:非対象|対象外|変更対象外|非変更|触れない|触れません|触らない|触りません|変更しない|変更しません)(?:ファイル|パス|もの)?(?:\*\*)?\s*[:：](?:\*\*)?\s*` +
    `${LIST}\\s*。?\\s*$`,
);

/** A closing parenthetical note, or a `参照のみ` sentence after a period. */
const NOTE_RE =
  /\s*(?:[（(]([^（）()]*)[）)]|(?<=。)\s*(?:参照|読み取り|読む)(?:のみ|だけ)(?:です)?)\s*。?\s*$/;
/** Notes known to add nothing: a restatement or a reason. Others may reverse the line. */
const HARMLESS_NOTE_RE =
  /^(?:保護パス(?:です)?|参照(?:する)?(?:のみ|だけ)|読み取り(?:のみ|専用)|読むだけ|既存のまま|現状のまま)$|(?:ため|ので|から)(?:です)?。?$/;
/** A note naming any change or exception is never dropped. */
const CHANGE_WORD_RE =
  /ただし|但し|除|以外|例外|追加|修正|削除|新規|作成|移動|改名|分割|置換|置き換|更新|書き換|差し替|直[すし]|一部|入れ|足[すし]|変更|編集/;

/** The line without its harmless closing notes, so the predicate before them ends it. */
function trimNotes(line: string): string {
  for (;;) {
    const m = NOTE_RE.exec(line);
    if (!m) return line;
    const note = m[1]?.trim();
    if (note !== undefined) {
      const rest = note.replace(new RegExp(NEG, 'g'), '');
      if (!HARMLESS_NOTE_RE.test(note) || CHANGE_WORD_RE.test(rest)) return line;
    }
    line = line.slice(0, m.index);
  }
}

/** The WHOLE heading must name a non-goal; containing the word is not enough. */
const NON_GOAL_HEADING_RE =
  /^(非対象|対象外|変更対象外|非変更|触れない|触らない|変更しない|やらないこと)の?(ファイル|パス|もの)?(一覧)?(（(やらないこと|触れない|変更しない|保護パス|参照のみ)）)?$/;

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const ACTION_COLUMN_RE = /^(種別|区分|扱い|操作|変更内容)$/;
const UNTOUCHED_CELL_RE = new RegExp(`^(?:${NEG}|非変更|参照のみ)(?:です|。)*$`);
const CHANGE_CELL_RE = /^(新規|新規作成|変更|追加|削除|修正|移動|改名|分割)$/;
const BULLET_RE = new RegExp(`^\\s*(?:[-*+]|\\d+[.)])\\s+(?:\\[[ xX]\\]\\s*)?(${ATOM})`);

/** Slash-normalized path without line suffix, sentence period, bold or `./`. */
function normalize(raw: string): string {
  let path = raw.replace(/`/g, '').trim().replace(/\\/g, '/');
  if (path.startsWith('**') && path.endsWith('**') && !path.startsWith('**/') && path.length > 4) {
    path = path.slice(2, -2);
  }
  return path
    .replace(/\.+$/, '')
    .replace(/:\d+(:\d+)?$/, '')
    .replace(/^(\.\/)+/, '');
}

/** Whether a glob / directory token could cover a protected target. */
function covers(path: string): boolean {
  // 裸の ** も階層をまたぐため、スラッシュのない再帰 glob を除外しない。
  if (!path.includes('/') && !path.includes('**')) return false;
  if (!(/[*{]/.test(path) || path.endsWith('/'))) return false;
  const prefix = path.split(/[*{]/)[0].replace(/^rapitas-backend\//, '');
  return TARGETS.some((target) => target.startsWith(prefix));
}

/** Record `raw` when it names (or, with `broad`, covers) a protected path. */
function judge(raw: string, broad: boolean, out: Set<string>): void {
  const path = normalize(raw);
  const lower = path.toLowerCase();
  if (DIR_RE.test(lower) || PREFIX_RE.test(lower) || (broad && covers(lower))) out.add(path);
}

const plain = (cell: string) => cell.replace(/[*_`~]/g, '').trim();
const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/** Judge one table row, skipping it when its action column says it is untouched. */
function judgeRow(cells: string[], header: string[], out: Set<string>): void {
  const untouched = cells.findIndex(
    (c, i) =>
      ACTION_COLUMN_RE.test(plain(header[i] ?? '')) && UNTOUCHED_CELL_RE.test(trimNotes(plain(c))),
  );
  if (untouched >= 0 && !cells.some((c) => CHANGE_CELL_RE.test(plain(c)))) return;
  for (const cell of cells) {
    const tokens = cell.match(TOKEN_RE) ?? [];
    // A directory counts as a declaration only when the cell is nothing else.
    const alone = tokens.length === 1 && cell.replace(/`/g, '').trim() === tokens[0];
    for (const token of tokens) judge(token, alone, out);
  }
}

/** Judge one non-table line, skipping only the paths it explicitly leaves alone. */
function judgeLine(line: string, out: Set<string>): void {
  const trimmed = trimNotes(line);
  if (LABEL_RE.test(trimmed)) return;
  // Both strings are tried: a parenthetical can be the predicate itself. `trimmed`
  // is a prefix of `line`, so the match offsets hold for either.
  const predicate = PREDICATE_RES.flatMap((re) => [re.exec(line), re.exec(trimmed)]).find(Boolean);
  const skipFrom = predicate?.index ?? -1;
  const skipTo = predicate ? predicate.index + predicate[1].length : -1;
  const bullet = BULLET_RE.exec(line);
  const leadingAt = bullet ? bullet[0].length - bullet[1].length : -1;
  for (const m of line.matchAll(TOKEN_RE)) {
    if (m.index >= skipFrom && m.index < skipTo) continue;
    const leading = m.index >= leadingAt && m.index <= leadingAt + 1 && leadingAt >= 0;
    judge(m[0], leading, out);
  }
}

/** Heading title without decoration and numbering. */
const headingTitle = (title: string) =>
  plain(title)
    .replace(/^(?:\d+(?:\.\d+)*[.)]?|[-–—・■●▶])\s*/, '')
    .trim();

const isFilesHeading = (title: string) =>
  !NON_GOAL_HEADING_RE.test(title) && PLAN_FILES_SECTION_HEADINGS.some((h) => title.includes(h));

/**
 * Judge the changed-files sections of the body (sub-headings and code blocks
 * included), or the whole body when no such section exists.
 */
function judgeBody(content: string, out: Set<string>): void {
  const lines = content.split(/\r?\n/);
  let inFence = false;
  const headings = lines.map((line) => {
    if (line.trim().startsWith('```')) inFence = !inFence;
    const m = inFence ? null : HEADING_RE.exec(line);
    return m ? { level: m[1].length, title: headingTitle(m[2]) } : null;
  });
  const wholeBody = !headings.some((h) => h && isFilesHeading(h.title));

  let sectionLevel = 0;
  let skipLevel = 0;
  let header: string[] | null = null;
  lines.forEach((line, i) => {
    const heading = headings[i];
    if (heading) {
      if (heading.level <= sectionLevel) sectionLevel = 0;
      if (heading.level <= skipLevel) skipLevel = 0;
      if (!sectionLevel && isFilesHeading(heading.title)) sectionLevel = heading.level;
      if (!skipLevel && NON_GOAL_HEADING_RE.test(heading.title)) skipLevel = heading.level;
    }
    const isRow = line.trim().startsWith('|');
    if (!isRow) header = null;
    if (skipLevel || (!wholeBody && !sectionLevel)) return;
    if (!isRow) return judgeLine(line, out);
    const cells = cellsOf(line);
    if (header) return judgeRow(cells, header, out);
    header = cells;
    // The first row names the columns, but a header-less list must still be read.
    judgeRow(cells, [], out);
  });
}

/** The files of a readable declaration fence that lists at least one, else null. */
function declaredFiles(planContent: string): string[] | null {
  const parsed = parsePlanDeclaration(planContent);
  const usable = parsed.source === 'fence' && parsed.declaration.files.length > 0;
  return usable ? parsed.declaration.files : null;
}

/**
 * Schema paths a plan says it will change, read the same way as the protected
 * paths: the declaration first, the body only without one.
 *
 * NOTE: With a declaration, prose such as "no schema change needed" is ignored.
 * A schema file left out of it is not held here; the verify-time schema-change
 * gate still refuses it without a human override.
 *
 * @param planContent - plan.md text. / plan.md の内容
 * @param readBody - How the caller reads paths from the body. / 本文の読み方
 * @returns Declared prisma/schema entries (directories and globs included), or
 *   the schema files readBody finds. / スキーマのパス一覧
 */
export function selectDeclaredSchemaPaths(
  planContent: string,
  readBody: (content: string) => string[],
): string[] {
  const files = declaredFiles(planContent);
  if (!files) return readBody(planContent).filter(isSchemaFilePath);
  // Bounded by `/` or the end, so the generated schema.desktop never matches.
  return files.filter((file) => /(^|\/)prisma\/schema(\/|$)/.test(normalize(file).toLowerCase()));
}

/**
 * Protected paths a plan says it will change: the files of its
 * `json:plan-declaration` fence, or, when it has no readable fence listing at
 * least one file, the changed-files sections of the body.
 *
 * @param planContent - plan.md text. / plan.md の内容
 * @returns Unique forward-slash paths as written; [] when none. / 保護パス一覧
 */
export function findProtectedPlanPaths(planContent: string | null | undefined): string[] {
  const out = new Set<string>();
  if (!planContent) return [];
  // NOTE: A fence with files is the plan's own statement of its change set; prose
  // such as "no change to <path> is needed" cannot be told apart reliably, so the
  // body is not read (same rule as overlap-plan-files). Limit: a protected path
  // left out of the fence is not held here, and the tamper check, which accepts
  // body mentions, may not stop it either.
  const files = declaredFiles(planContent);
  if (files) {
    // Every entry is a file to add or modify, so none is ever excluded.
    for (const file of files) judge(file, true, out);
    return [...out];
  }
  judgeBody(planContent, out);
  return [...out];
}

/**
 * Protected paths mentioned ANYWHERE in a text, for documents that ask whether
 * a path may be touched (a question.md, task 1654). Unlike
 * {@link findProtectedPlanPaths}, no section, heading, table column or
 * negation ("not changed") narrows it: a question about a protected path is a
 * human's decision either way. Only globs are judged broadly, so a bare
 * directory such as `services/` does not hold every question.
 *
 * @param text - Text to scan / 走査する文字列
 * @returns Unique forward-slash paths as written; [] when none / 保護パス一覧
 */
export function findProtectedPathMentions(text: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const m of (text ?? '').matchAll(TOKEN_RE)) judge(m[0], /[*{]/.test(m[0]), out);
  return [...out];
}
