/**
 * project-docs-check
 *
 * Runs the documentation check a project declares in its own package.json, for
 * a documentation-only change in a project without rapitas's docs scripts.
 * Not responsible for deciding which checks are absent (existing-test-suite.ts)
 * or for judging a claim (workflow/verify-claim.docs-only.ts).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { runCmd } from './verify-command-runner';
import { MAX_DETAIL_CHARS, type VerificationCheck } from './verification-check-types';

/**
 * Script names read as "check the documentation", first match wins. A closed
 * list: a looser match would run unrelated scripts such as `docs:html`.
 */
const DOCS_SCRIPT_NAMES = ['check:docs', 'docs:check', 'lint:docs', 'docs:lint'] as const;

/** The outcome of the project's own docs check, to be reported as an absent check's result. */
export type ProjectDocsResult = Omit<VerificationCheck, 'name'>;

/**
 * The docs check script the project's root package.json declares.
 *
 * NOTE: Read from the worktree only. A documentation-only change cannot touch
 * package.json or a script, so this is also what the diff base declares.
 *
 * @param workdir - Worktree root / worktree ルート
 * @returns Script name, or null when none is declared or the file is unreadable / スクリプト名。無ければ null
 */
export function findProjectDocsScript(workdir: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(workdir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    const found = DOCS_SCRIPT_NAMES.find((name) => {
      const body = pkg.scripts?.[name];
      return typeof body === 'string' && body.trim() !== '';
    });
    return found ?? null;
  } catch {
    return null;
  }
}

/**
 * Run the project's docs check.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param script - Name from findProjectDocsScript / スクリプト名
 * @returns Passed only on exit code 0; a run that could not finish is a failure / 終了コード0のときだけ合格
 */
export async function runProjectDocsCheck(
  workdir: string,
  script: string,
): Promise<ProjectDocsResult> {
  const command = `npm run ${script}`;
  const res = await runCmd(command, workdir);
  const ok = res.code === 0 && !res.failure;
  const output = `${res.stdout}\n${res.stderr}`.trim();
  return {
    ran: true,
    ok,
    errorCount: ok ? 0 : 1,
    details: ok
      ? `プロジェクト自身の文書の検査を実行した: ${command}（終了コード 0）`
      : `プロジェクト自身の文書の検査が失敗した: ${command}（終了コード ${res.code}）\n${output}`.slice(
          0,
          MAX_DETAIL_CHARS,
        ),
  };
}
