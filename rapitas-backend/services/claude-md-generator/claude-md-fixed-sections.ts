/**
 * claude-md-fixed-sections
 *
 * Writes the two CLAUDE.md sections that must match the scaffold and rapitas
 * itself (Development Commands, Git Policy) and puts them into a document.
 * NOT responsible for any other section, nor for deciding the package manager
 * (project-bootstrap-package-manager owns that rule).
 */

import { resolvePackageManager } from '../organization/project-bootstrap-package-manager';
import type { ScaffoldFile } from './document-package-prompt';

const COMMANDS_TITLE = '# Development Commands';
const GIT_TITLE = '# Git Policy';
const DEPENDENCIES_LINE = '依存は rapitas が用意する。担当は install を実行しない。';

/** Anything else could break out of the code block the names are listed in. */
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/;
/** `npm run install` would be the install line this section must not have. */
const INSTALL_SCRIPTS = new Set(['preinstall', 'install', 'postinstall']);

/** Script names of a manifest that are safe to list; none when it cannot be read. */
function scriptNames(manifest: string | null): string[] {
  if (manifest === null) return [];
  let scripts: unknown;
  try {
    scripts = JSON.parse(manifest.replace(/^\uFEFF/, ''))?.scripts;
  } catch {
    // A broken manifest must not fail the generation; only the list is dropped.
    return [];
  }
  if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return [];
  return Object.entries(scripts)
    .filter(
      ([name, command]) =>
        typeof command === 'string' && SCRIPT_NAME.test(name) && !INSTALL_SCRIPTS.has(name),
    )
    .map(([name]) => name);
}

/**
 * The Development Commands section for a scaffold.
 *
 * @param scaffold - Generated files; only the root manifest and lockfiles matter / 雛形のファイル一覧
 * @returns The section without a trailing newline / 末尾改行の無い節
 */
export function renderCommandsSection(scaffold: ScaffoldFile[]): string {
  // The writer normalizes separators and keeps the first of duplicate paths.
  const files = scaffold.map((f) => ({ ...f, path: f.path.replace(/\\/g, '/') }));
  const manifest = files.find((f) => f.path === 'package.json')?.content ?? null;
  const head = `${COMMANDS_TITLE}\n\n${DEPENDENCIES_LINE}`;
  const names = scriptNames(manifest);
  if (names.length === 0) return head;
  const pm = resolvePackageManager(manifest, (name) => files.some((f) => f.path === name));
  return `${head}\n\n\`\`\`bash\n${names.map((n) => `${pm} run ${n}`).join('\n')}\n\`\`\``;
}

/**
 * The Git Policy section, the same for every project.
 *
 * @returns The section without a trailing newline / 末尾改行の無い節
 */
export function renderGitPolicySection(): string {
  return [
    GIT_TITLE,
    '',
    '- ブランチの基点は `develop`。PR は `develop` 向けに作る。',
    '- マージは検査の通過後に rapitas が行う。',
    '- コミット規約: feat / fix / docs / refactor / test / chore（imperative mood・英語）',
  ].join('\n');
}

/**
 * Up to 3 spaces: from 4 columns (a tab is 4) the line is indented code, not a
 * fence. The list marker is captured too, so that the indented closing line of a
 * fence opened on a list line is not taken for a new opener.
 */
const FENCE_OPEN = /^( {0,3}(?:(?:[-*+]|\d{1,9}[.)]) {1,4})?)(`{3,}(?=[^`]*$)|~{3,})/;

/** Line index of the fence closing the one opened at `from`, or -1. */
function closingLine(lines: string[], from: number, prefix: string, open: string): number {
  // A fence inside a list item starts at the item's content column.
  const column = prefix.trim() ? prefix.length : 0;
  for (let j = from + 1; j < lines.length; j++) {
    const indent = lines[j].length - lines[j].replace(/^ +/, '').length;
    // A less indented line ends the list item, and the fence with it.
    if (indent < column && lines[j].trim()) return -1;
    const marker = /^ *(`{3,}|~{3,})\s*$/.exec(lines[j])?.[1];
    if (!marker || indent < column || indent > column + 3) continue;
    if (marker[0] === open[0] && marker.length >= open.length) return j;
  }
  return -1;
}

/**
 * Indexes of the lines inside a closed fenced code block (fences included).
 * An unclosed fence counts as an ordinary line: treating the rest of the
 * document as code would delete every following section on replacement.
 */
function fencedLines(lines: string[]): Set<number> {
  const inside = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const found = FENCE_OPEN.exec(lines[i]);
    if (!found) continue;
    const close = closingLine(lines, i, found[1], found[2]);
    if (close < 0) continue;
    for (let j = i; j <= close; j++) inside.add(j);
    i = close;
  }
  return inside;
}

/** Splits at level-1 headings; the first block is whatever precedes the first one. */
function splitSections(lines: string[]): string[][] {
  const fenced = fencedLines(lines);
  const blocks: string[][] = [[]];
  lines.forEach((line, i) => {
    if (!fenced.has(i) && line.startsWith('# ')) blocks.push([]);
    blocks[blocks.length - 1].push(line);
  });
  return blocks;
}

/** Drops trailing blank lines and, when anything is left, adds exactly one. */
function withOneBlankAfter(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  return end === 0 ? [] : [...lines.slice(0, end), ''];
}

/**
 * Replaces the section headed `title` with `section`, or inserts it.
 *
 * @param lines - Document lines / 文書の行
 * @param section - The new section, heading first / 見出しから始まる新しい節
 * @param anchor - Heading to insert next to when the section is absent / 挿入の目印
 * @param side - Which side of the anchor / 目印の前か後か
 */
function putSection(
  lines: string[],
  section: string,
  anchor: string,
  side: 'before' | 'after',
): string[] {
  const own = section.split('\n');
  const title = own[0];
  const [preamble, ...sections] = splitSections(lines);
  const is = (heading: string) => (block: string[]) => block[0].trimEnd() === heading;

  let at = sections.findIndex(is(title));
  const kept = sections.filter((block, i) => i === at || !is(title)(block));
  if (at < 0) {
    const found = kept.findIndex(is(anchor));
    at = found < 0 ? kept.length : found + (side === 'after' ? 1 : 0);
    kept.splice(at, 0, []);
  }
  kept[at] = at < kept.length - 1 ? [...own, ''] : own;

  const before = [preamble, ...kept.slice(0, at)].flat();
  return [...withOneBlankAfter(before), ...kept.slice(at).flat()];
}

/**
 * Make a CLAUDE.md carry the system's two sections, whatever the model wrote.
 * Applying it twice gives the same text.
 *
 * @param claudeMd - The model's or the template's document / モデルか雛形の文面
 * @param scaffold - Generated files / 雛形のファイル一覧
 * @returns The document with the same line endings / 同じ改行コードの文面
 */
export function applyFixedSections(claudeMd: string, scaffold: ScaffoldFile[]): string {
  const eol = claudeMd.includes('\r\n') ? '\r\n' : '\n';
  const withCommands = putSection(
    claudeMd.split(/\r?\n/),
    renderCommandsSection(scaffold),
    '# Project Overview',
    'after',
  );
  return putSection(withCommands, renderGitPolicySection(), '# Claude Behavior', 'before').join(
    eol,
  );
}
