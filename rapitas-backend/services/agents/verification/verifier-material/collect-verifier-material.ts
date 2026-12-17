/**
 * collect-verifier-material
 *
 * Reads from the task worktree what the disputed findings point at (cited files
 * and definitions of named functions) and formats it for the verifier seat,
 * saying what could not be shown and why. Read-only and never throws: an escaped
 * error would turn the whole review into "unavailable" and lose the findings.
 * Not responsible for the plan text or the prompt (verifier-seat.ts).
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ReviewFinding } from '../review-findings';
import { containsSecretToken, isSecretPath } from '../check-catalog/secret-patterns';
import {
  MAX_EXCERPTS,
  extractFindingReferences,
  isInside,
  mergeExcerpts,
  narrow,
  resolvePaths,
  selectRoundRobin,
  type FindingReferences,
  type Wanted,
} from './finding-references';
import * as ex from './excerpt';
import { renderRelatedTests, type ImportScanner } from './related-tests-material';

const execFileAsync = promisify(execFile);
const MAX_NOTES = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCHED_FILES = 200;
const HEAD_LINES = 120;
const GIT_TIMEOUT_MS = 15_000;
const CODE_FILE_RE = /\.(tsx?|jsx?|mjs|cjs|rs|dart|py|go|java|kt|swift|prisma|sql)$/i;

/** Injectable I/O, so tests can fix the order of events. */
export interface MaterialDeps {
  git?: (args: string[], cwd: string) => Promise<string>;
  openFile?: (path: string, flags: number) => Promise<FileHandle>;
  /** Import scanner loader; tests inject a failing one to prove the degraded path. */
  loadScanner?: () => ImportScanner | null;
}

type FileText = { lines: string[]; size: number } | { refused: string };

const defaultGit = async (args: string[], cwd: string): Promise<string> => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
};

/** Read one listed file, refusing anything that must not leave the machine. */
async function readListedFile(
  root: string,
  rel: string,
  openFile: NonNullable<MaterialDeps['openFile']>,
): Promise<FileText> {
  if (isSecretPath(rel)) return { refused: 'は秘密情報を含みうる名前のため本文を渡しません' };
  try {
    const real = await realpath(join(root, rel));
    if (!isInside(await realpath(root), real) || isSecretPath(real)) {
      return { refused: 'は作業ツリーの外か秘密ファイルを指すため本文を渡しません' };
    }
    const handle = await openFile(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await handle.stat()).isFile()) return { refused: 'は通常のファイルではありません' };
      // Limit the bytes actually read: a stat would not stop later growth.
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let length = 0;
      let bytesRead = 0;
      do {
        ({ bytesRead } = await handle.read(buffer, length, buffer.length - length, length));
        length += bytesRead;
      } while (bytesRead > 0 && length < buffer.length);
      if (length > MAX_FILE_BYTES) return { refused: 'は2MBを超えるため本文を渡しません' };
      const text = buffer.toString('utf8', 0, length);
      if (text.includes('\u0000')) return { refused: 'はバイナリのため本文を渡しません' };
      if (containsSecretToken(text)) {
        return { refused: 'は秘密情報らしい文字列を含むため本文を渡しません' };
      }
      return { lines: ex.splitLines(text), size: text.length };
    } finally {
      await handle.close().catch(() => {});
    }
  } catch (err) {
    return { refused: `を読めません（${(err as NodeJS.ErrnoException).code ?? 'error'}）` };
  }
}

async function collect(
  root: string,
  refs: FindingReferences[],
  changed: string[],
  {
    git,
    openFile,
    loadScanner,
  }: Required<Pick<MaterialDeps, 'git' | 'openFile'>> & Pick<MaterialDeps, 'loadScanner'>,
  note: (finding: number, text: string) => void,
): Promise<string> {
  const files = (await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root))
    .split('\0')
    .filter(Boolean);
  const listed = new Set(files);
  const isChanged = (f: string) => changed.includes(f);
  const cache = new Map<string, Promise<FileText>>();
  const read = (rel: string) => {
    const hit = cache.get(rel) ?? readListedFile(root, rel, openFile);
    cache.set(rel, hit);
    return hit;
  };

  // One grep for every identifier; it only names candidate files, lines come from the read.
  const names = [...new Set(refs.flatMap((r) => r.identifiers))];
  let candidates: string[] = [];
  let searchFailed = false;
  if (names.length > 0) {
    const args = ['grep', '-z', '-n', '-I', '-F', '-w', '--untracked'];
    try {
      const out = await git([...args, ...names.flatMap((n) => ['-e', n])], root);
      candidates = [...new Set(out.split('\n').map((row) => row.split('\0')[0]!))].filter(
        (f) => listed.has(f) && CODE_FILE_RE.test(f) && !isSecretPath(f),
      );
    } catch (err) {
      // Exit code 1 means "no match", not a failure.
      searchFailed = (err as { code?: unknown }).code !== 1;
    }
  }
  candidates.sort((a, b) => Number(isChanged(b)) - Number(isChanged(a)));

  const perFinding: Wanted[][] = [];
  // First finding that names each file, so a related-tests note points at a finding.
  const namedBy = new Map<string, number>();
  for (const [i, ref] of refs.entries()) {
    const no = i + 1;
    const mine: Wanted[] = [];
    perFinding.push(mine);
    const want = (path: string, range: ex.ExcerptRange) => mine.push({ path, range });
    if (ref.paths.length === 0 && ref.identifiers.length === 0) {
      note(no, 'ファイルや関数の参照がありません');
    }
    if (ref.droppedIdentifiers > 0) {
      note(no, `識別子の上限を超えたため ${ref.droppedIdentifiers} 個は検索していません`);
    }
    const cited = resolvePaths(root, files, ref.paths, changed, (text) => note(no, text));
    for (const { path, lines: cites } of cited) {
      const file = await read(path);
      if ('refused' in file) {
        note(no, `${path} ${file.refused}`);
        continue;
      }
      // NOTE: Only files that could be read count as named — `ls-files --cached` also lists
      // deleted tracked files, and a missing target must not be treated as existing.
      if (!namedBy.has(path)) namedBy.set(path, no);
      if (file.size <= ex.WHOLE_FILE_CHARS) {
        const focus = cites.map((c) => c.start).filter((n) => n <= file.lines.length);
        want(path, { start: 1, end: file.lines.length, focus });
        continue;
      }
      for (const c of cites) {
        if (c.start > file.lines.length) {
          note(no, `${path} に L${c.start} はありません（全${file.lines.length}行）`);
        } else want(path, ex.rangeAroundLines(file.lines, c.start, c.end));
      }
      const defined = ref.identifiers.some((n) => ex.findDefinitionLines(file.lines, n).length > 0);
      // Definitions are added by the identifier pass below.
      if (cites.length > 0 || defined) continue;
      const uses = ex.rangesAroundOccurrences(file.lines, ref.identifiers);
      uses.forEach((range) => want(path, range));
      if (uses.length === 0) {
        note(no, `${path} は該当箇所を特定できないため先頭だけを示します`);
        want(path, { start: 1, end: Math.min(HEAD_LINES, file.lines.length), focus: [] });
      }
    }

    if (ref.identifiers.length === 0) continue;
    if (searchFailed) {
      note(no, '定義の検索に失敗したため、名前の挙がった関数の定義は集めていません');
      continue;
    }
    const pool = [...new Set([...cited.map((c) => c.path), ...candidates])];
    if (pool.length > MAX_SEARCHED_FILES) {
      note(no, `定義の検索は ${MAX_SEARCHED_FILES} ファイルまでで打ち切りました`);
    }
    for (const name of ref.identifiers) {
      const found: Array<{ path: string; line: number; lines: string[] }> = [];
      for (const path of pool.slice(0, MAX_SEARCHED_FILES)) {
        const file = await read(path);
        if ('refused' in file) continue;
        for (const line of ex.findDefinitionLines(file.lines, name)) {
          found.push({ path, line, lines: file.lines });
        }
      }
      if (found.length === 0) note(no, `${name} の定義が見つかりません`);
      const picked = narrow(
        found,
        (d) => isChanged(d.path) || cited.some((c) => c.path === d.path),
        (count) => note(no, `${name} の定義は候補が${count}件あります（最大3件を表示）`),
      );
      picked.forEach((d) => want(d.path, ex.rangeAroundDefinition(d.lines, d.line)));
    }
  }

  const lists = mergeExcerpts(perFinding);
  const shown = [...selectRoundRobin(lists)];
  const bodies = await Promise.all(
    shown.map(async (e) => ({ ...e, lines: ((await read(e.path)) as { lines: string[] }).lines })),
  );
  const headers = bodies.map(
    (b) =>
      `#### ${b.path} L${b.range.start}–${b.range.end} / 全${b.lines.length}行（指摘 ${[...b.findings].join(', ')}）`,
  );
  const dropped = new Set(lists.flat()).size - shown.length;
  const tail = dropped ? `抜粋の上限 ${MAX_EXCERPTS} 件を超えたため ${dropped} 件を省きました` : '';
  // Headers, separators and the tail line count against the code limit too.
  const overhead = [...headers, tail].reduce((sum, text) => sum + text.length + 3, 0);
  const budgets = ex.allocateBudgets(
    bodies.map((b) => ex.renderedSize(b.lines, b.range)),
    Math.max(0, ex.MAX_CODE_CHARS - overhead),
  );
  const blocks = bodies.map(
    (b, i) => `${headers[i]}\n${ex.renderRange(b.lines, b.range, budgets[i]!)}`,
  );
  // NOTE: Appended to the excerpts (not a separate prompt argument) so the seat sees the
  // notes and the test list in one block; the section never throws, failures are notes.
  const related = await renderRelatedTests(root, [...namedBy.keys()], {
    git,
    read: read as (rel: string) => Promise<{ lines: string[] } | { refused: string }>,
    listed,
    loadScanner,
  });
  related.notes.forEach((text) => note([...namedBy.values()][0] ?? 1, text));
  return [...blocks, tail, related.section].filter(Boolean).join('\n\n');
}

/**
 * Collect the worktree text the disputed findings point at.
 *
 * @param p.worktreePath - Task worktree; nothing is read without it / 作業ツリー
 * @param p.disputed - Findings in the order the verifier numbers them / 争点の指摘
 * @param p.changedFiles - Files of the diff, preferred among candidates / 差分のファイル
 * @param deps - Injectable git runner and file open / 差し替え用
 * @returns Notes and numbered excerpts / 注記と行番号付きの抜粋
 */
export async function collectVerifierMaterial(
  p: { worktreePath?: string | null; disputed: ReviewFinding[]; changedFiles?: string[] },
  deps: MaterialDeps = {},
): Promise<string> {
  const notes: string[] = [];
  // Names come from model output, so a note is clipped in the middle to keep its reason.
  const clip = (text: string) =>
    text.length > 300 ? `${text.slice(0, 200)}…${text.slice(-80)}` : text;
  const note = (finding: number, text: string) => notes.push(`- 指摘${finding}: ${clip(text)}`);
  const everyFinding = p.disputed.map((_, i) => i + 1).join(', ');
  let body = '';
  try {
    if (!p.worktreePath) {
      notes.push(`- 指摘${everyFinding}: 作業ツリーの指定がないため本文を収集していません`);
    } else {
      body = await collect(
        p.worktreePath,
        p.disputed.map(extractFindingReferences),
        (p.changedFiles ?? []).map((f) => f.replace(/\\/g, '/')),
        {
          git: deps.git ?? defaultGit,
          openFile: deps.openFile ?? open,
          loadScanner: deps.loadScanner,
        },
        note,
      );
    }
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    notes.push(`- 指摘${everyFinding}: 本文の収集に失敗しました（${reason}）`);
  }
  const unique = [...new Set(notes)];
  if (unique.length > MAX_NOTES) {
    unique.splice(MAX_NOTES, Infinity, `- 注記はほかに ${unique.length - MAX_NOTES} 件あります`);
  }
  return [unique.length > 0 ? `### 注記\n${unique.join('\n')}` : '', body]
    .filter(Boolean)
    .join('\n\n');
}
