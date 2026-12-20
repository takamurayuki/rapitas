/**
 * verifier-project-format
 *
 * The prettier check for one project root of the agent's changed files. Not
 * responsible for deciding which failures predate the change (format-baseline.ts).
 */
import { extname, join, relative } from 'path';
import { buildFileCommands } from './command-batches';
import { splitByFormatBaseline } from './format-baseline';
import { runCmd } from './verify-command-runner';
import { MAX_DETAIL_CHARS, type VerificationCheck } from './verification-check-types';
import { resolveBin } from './verifier-project-lint';

/** Extensions the CI prettier steps check (backend *.ts / frontend src globs). */
const FORMAT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.css', '.md']);

/**
 * Prettier-checks a project's changed files — CI's "Check formatting" steps
 * run `prettier --check`, so an unformatted file passes the local eslint gate
 * yet still bounces the PR at CI (a whole ci_repair round for whitespace).
 * Skips silently when the project has no prettier binary (not every repo
 * formats with prettier); prettier itself respects .prettierignore. Files that were
 * already unformatted are excused where nothing enforces the format (format-baseline.ts).
 *
 * @param projectRoot - Directory of the package.json / プロジェクトルート
 * @param workdir - Worktree root / worktree のルート
 * @param relFiles - Changed files, relative to workdir / 変更ファイル
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @returns The check, or null when prettier does not apply / 検査結果。対象外は null
 */
export async function formatProject(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
  preferredBaseBranch?: string | null,
): Promise<VerificationCheck | null> {
  const files = relFiles.filter((f) => FORMAT_EXTENSIONS.has(extname(f).toLowerCase()));
  if (files.length === 0) return null;
  const bin = resolveBin(projectRoot, workdir, 'prettier');
  if (!bin) return null;
  const names = files.map((f) => relative(projectRoot, join(workdir, f)).replace(/\\/g, '/'));
  const args = names.map((f) => `"${f}"`);
  const results = [];
  for (const command of buildFileCommands(`"${bin}" --check --ignore-unknown`, args)) {
    results.push(await runCmd(command, projectRoot, { heavy: true }));
  }
  const formatted = results.every((result) => result.code === 0);
  const res = {
    stdout: results.map((result) => result.stdout).join('\n'),
    stderr: results.map((result) => result.stderr).join('\n'),
  };
  const split = formatted
    ? null
    : await splitByFormatBaseline({
        bin,
        projectRoot,
        workdir,
        preferredBaseBranch,
        stderr: res.stderr,
        files: names,
      });
  const ok = formatted || split?.introduced.length === 0;
  const failing = split ? split.introduced.join('\n') : res.stderr || res.stdout;
  const details = ok
    ? 'prettier: all changed files formatted'
    : `prettier --check に失敗（CI の formatting チェックで落ちます）。\`prettier --write\` で整形してください:\n${failing}`;
  const old = split?.preExisting.length
    ? `\n変更前から整形に合っていないので失敗に数えないファイル: ${split.preExisting.join(', ')}`
    : '';
  return {
    name: 'format',
    ran: true,
    ok,
    errorCount: ok
      ? 0
      : (split?.introduced.length ?? Math.max(1, (res.stderr.match(/^\[warn\]/gm) ?? []).length)),
    details: (details + old).slice(0, MAX_DETAIL_CHARS),
  };
}
