/**
 * unrunnable-tests
 *
 * Finds test files that no scoped test command would run. Not responsible for
 * running anything or for choosing which files are in scope.
 */
import { join, relative } from 'path';
import { buildScopedTestCommands } from './related-tests';

/**
 * Files no test command would run (Playwright specs, runners that cannot be
 * scoped to files). testProject drops some of these without a trace, so each
 * file must appear quoted in the commands built for its project (task 1699 F2).
 *
 * @param workdir - Worktree root / worktree ルート
 * @param groups - Files relative to workdir by project root / プロジェクトごとのファイル
 * @returns Files relative to workdir that would not run / 実行されないファイル
 */
export function findUnrunnable(workdir: string, groups: Map<string, string[]>): string[] {
  const out: string[] = [];
  for (const [projectRoot, relFiles] of groups) {
    const commands = buildScopedTestCommands(projectRoot, workdir, relFiles) ?? [];
    for (const f of relFiles) {
      const projectRel = relative(projectRoot, join(workdir, f)).replace(/\\/g, '/');
      if (!commands.some((c) => c.includes(`"${projectRel}"`))) out.push(f);
    }
  }
  return out;
}
