/**
 * format-baseline
 *
 * Tells which unformatted files were already unformatted before the change, for
 * projects that configure prettier but never check it. Such a file can only be
 * "fixed" by reformatting lines the task did not touch. Anything that cannot be
 * established stays the change's failure. Not responsible for running the check
 * itself (verifier-project-lint.ts).
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import { isShellSafePath } from './shell-safe-path';
import { diffBaseRef } from './verifier-changed-files';
import { runCmd } from './verify-command-runner';

const CHECKS_FORMAT_RE = /\bprettier\b[^\n]*\s(?:--check|-c|--list-different|-l)\b/;
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const SUMMARY_RE = /^Code style issues /;

function read(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** True when a package.json script or a CI workflow of the project checks formatting. */
function enforcesFormat(projectRoot: string, workdir: string): boolean {
  const workflows = join(workdir, '.github', 'workflows');
  const files = [
    join(projectRoot, 'package.json'),
    join(workdir, 'package.json'),
    ...(existsSync(workflows) ? readdirSync(workflows).map((f) => join(workflows, f)) : []),
  ];
  return files.some((file) => CHECKS_FORMAT_RE.test(read(file)));
}

/** Files prettier reported as unformatted, or null when it reported anything else. */
function unformattedFiles(stderr: string, files: string[]): string[] | null {
  const lines = stderr.replace(ANSI_RE, '').split(/\r?\n/).filter(Boolean);
  const named: string[] = [];
  for (const line of lines) {
    const text = line.startsWith('[warn] ') ? line.slice('[warn] '.length) : null;
    if (text && SUMMARY_RE.test(text)) continue;
    if (!text || !files.includes(text)) return null;
    named.push(text);
  }
  return named.length > 0 ? named : null;
}

/**
 * Splits the files a failed `prettier --check` reported by whether the change is
 * responsible for them.
 *
 * @param input.bin - Prettier binary / prettier の実行ファイル
 * @param input.stderr - Output of the failed check / 失敗した検査の出力
 * @param input.files - Checked files, relative to projectRoot / 検査したファイル
 * @returns The split, or null when every failure counts (formatting is enforced, or
 *   something could not be read) / 振り分け。全部を失敗として数えるときは null
 */
export async function splitByFormatBaseline(input: {
  bin: string;
  stderr: string;
  files: string[];
  projectRoot: string;
  workdir: string;
  preferredBaseBranch?: string | null;
}): Promise<{ introduced: string[]; preExisting: string[] } | null> {
  const { bin, projectRoot, workdir } = input;
  const failing = unformattedFiles(input.stderr, input.files);
  if (!failing || enforcesFormat(projectRoot, workdir)) return null;
  const base = await diffBaseRef(workdir, input.preferredBaseBranch);
  // NOTE: 'HEAD' means no fork point was found; the task's own commits would excuse themselves.
  if (base === 'HEAD') return null;
  const introduced: string[] = [];
  const preExisting: string[] = [];
  const prefix = relative(workdir, projectRoot).replace(/\\/g, '/');
  for (const file of failing) {
    const inRepo = prefix ? `${prefix}/${file}` : file;
    const before = isShellSafePath(inRepo)
      ? await runCmd(
          // NOTE: a file absent from the base is empty input, which is formatted: a new file is never excused.
          `git show ${base}:"${inRepo}" | "${bin}" --check --stdin-filepath "${file}"`,
          projectRoot,
        )
      : null;
    // Exit 1 is "unformatted"; 2 is a crash or a syntax error and proves nothing.
    (before?.code === 1 ? preExisting : introduced).push(file);
  }
  return { introduced, preExisting };
}
