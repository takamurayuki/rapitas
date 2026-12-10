/**
 * ci-only-checks/markdownlint-check
 *
 * CI's "Lint Markdown files", scoped to the changed `.md` files (task 1851):
 * the same `npx --yes markdownlint-cli2` from the repository root, so it reads
 * the repository's own config. A tool that cannot run holds the verification as
 * unverifiable and is never a pass. Not responsible for unchanged documents.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildFileCommands } from '../command-batches';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { runCmd, type CmdResult } from '../verify-command-runner';

const WORKFLOW = '.github/workflows/markdownlint.yml';
const TIMEOUT_MS = 120_000;
// NOTE: Unpinned like the CI step (operator decision). `--no-globs` keeps a
// config's `globs` from adding files this change did not touch.
const COMMAND = 'npx --yes markdownlint-cli2 --no-globs';
// cmd.exe expands `%` even inside quotes; sh expands `$`, backticks and `\`.
const SHELL_UNSAFE_RE = /["$`%\\\x00-\x1f\x7f]/;
/** `<file>:<line>[:<column>] [error|warning] MD018/<alias> <description>` */
const FINDING_RE = /^(.+?):(\d+)(?::\d+)?(?: (error|warning))? (MD\d{3}\b.*)$/gm;

/** The real runner; an object so tests can replace it. */
export const markdownlintRunner: { run(command: string, cwd: string): Promise<CmdResult> } = {
  run: (command, cwd) => runCmd(command, cwd, { heavy: true, timeoutMs: TIMEOUT_MS }),
};

interface Finding {
  file: string;
  text: string;
}

/**
 * Whether this repository's CI runs markdownlint.
 *
 * @param workdir - Worktree root / worktree ルート
 * @returns True when the workflow exists / ワークフローがあれば true
 */
export function hasMarkdownlintGate(workdir: string): boolean {
  return existsSync(join(workdir, WORKFLOW));
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** Undo git's `core.quotePath` form (`"\346\227\245.md"`); other paths pass through. */
function decodeGitPath(path: string): string {
  if (!(path.length > 1 && path.startsWith('"') && path.endsWith('"'))) return path;
  const parts = path.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? [];
  const bytes = parts.map((part) => {
    if (!part.startsWith('\\')) return Buffer.from(part);
    if (part.length === 4) return Buffer.from([parseInt(part.slice(1), 8)]);
    const char = part[1]!;
    return Buffer.from([C_ESCAPES[char] ?? char.charCodeAt(0)]);
  });
  return Buffer.concat(bytes).toString('utf8');
}

/** File lookup; an object so tests can replace it. */
export const markdownlintFiles: { stat(path: string): { isFile(): boolean } } = {
  stat: (path) => statSync(path),
};

/**
 * True for a path that is still a file; deleted documents cannot be linted.
 * Any other read error throws, so an unreadable document is never skipped as deleted.
 */
function isFile(path: string): boolean {
  try {
    return markdownlintFiles.stat(path).isFile();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/** The tool could not be run on the change: hold the verification, never pass. */
const cannotRun = (reasons: string[]): VerificationCheck =>
  check({
    ran: false,
    ok: false,
    errorCount: 0,
    unverifiable: true,
    details: ['markdownlint を実行できませんでした', ...reasons].join('\n'),
  });

const check = (
  result: Pick<VerificationCheck, 'ran' | 'ok' | 'errorCount' | 'details'> &
    Partial<VerificationCheck>,
): VerificationCheck => ({
  ...result,
  name: 'markdownlint',
  details: result.details.slice(0, MAX_DETAIL_CHARS),
});

const outputOf = (res: CmdResult) => `${res.stdout}\n${res.stderr}`.replace(/\r\n/g, '\n').trim();

function findingsOf(output: string): Finding[] {
  return [...output.matchAll(FINDING_RE)]
    .filter((m) => m[3] !== 'warning')
    .map((m) => ({ file: m[1]!, text: `${m[1]}:${m[2]} ${m[4]}` }));
}

/** Turn the results of every batch into one verdict; findings beat a tool failure. */
function judge(results: CmdResult[]): VerificationCheck {
  const runs = results.map((res) => {
    const output = outputOf(res);
    // The summary line is the proof that the tool linted to the end.
    const completed = !res.failure && (res.code === 0 || res.code === 1);
    return {
      res,
      output,
      findings: findingsOf(output),
      completed: completed && /^Summary: \d+/m.test(output),
    };
  });
  const banner =
    runs.map((r) => /^markdownlint-cli2 v.+$/m.exec(r.output)?.[0]).find(Boolean) ?? '';
  const findings = runs.flatMap((r) => r.findings);
  const unparsed = runs.filter((r) => r.completed && r.res.code === 1 && r.findings.length === 0);
  const broken = runs.filter((r) => !r.completed);
  const tail = (r: (typeof runs)[number]) =>
    `終了コード ${r.res.code} ${r.res.failure ?? ''}\n${r.output.slice(-1_000)}`;

  if (findings.length > 0 || unparsed.length > 0) {
    return check({
      ran: true,
      ok: false,
      errorCount: findings.length || unparsed.length,
      ...(findings.length ? { failureFiles: [...new Set(findings.map((f) => f.file))] } : {}),
      details: [
        'markdownlint の誤り',
        banner,
        ...findings.map((f) => f.text),
        ...unparsed.map(tail),
      ].join('\n'),
    });
  }
  if (broken.length > 0) return cannotRun(broken.map(tail));
  return check({
    ran: true,
    ok: true,
    errorCount: 0,
    details: `markdownlint: 変更した .md に誤りなし\n${banner}`,
  });
}

/**
 * Lint the changed `.md` files the way CI does.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path, as git lists it / 全変更パス
 * @returns The check; unverifiable when the tool cannot run / 起動できなければ unverifiable
 */
export async function markdownlintCheck(
  workdir: string,
  allChanged: string[],
): Promise<VerificationCheck> {
  // Case-sensitive on purpose: CI's `**/*.md` runs on Linux.
  const documents = allChanged.map(decodeGitPath).filter((f) => f.endsWith('.md'));
  let files: string[];
  try {
    files = documents.filter((f) => isFile(join(workdir, f)));
  } catch (err) {
    return cannotRun([String(err)]);
  }
  const unsafe = files.filter((f) => SHELL_UNSAFE_RE.test(f));
  if (unsafe.length > 0) {
    return check({
      ran: true,
      ok: false,
      errorCount: unsafe.length,
      failureFiles: unsafe,
      details: [
        'シェルで安全に渡せないファイル名のため markdownlint を起動していません。改名してください:',
        ...unsafe.map((f) => JSON.stringify(f)),
      ].join('\n'),
    });
  }
  if (files.length === 0) {
    return check({
      ran: false,
      ok: true,
      errorCount: 0,
      details: '変更した .md がないため markdownlint は走らせていません',
    });
  }
  // A leading `:` makes the tool read `[id]` or `#` literally instead of as a glob.
  const quoted = files.map((f) => `":${f}"`);
  const results: CmdResult[] = [];
  for (const command of buildFileCommands(COMMAND, quoted)) {
    results.push(await markdownlintRunner.run(command, workdir));
  }
  return judge(results);
}
