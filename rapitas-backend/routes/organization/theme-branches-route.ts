/**
 * theme-branches-route
 *
 * `GET /themes/branches`: lists the branches of a remote repository URL via `git ls-remote`.
 * Not responsible for theme records (themes.ts, which mounts this one).
 */
import { Elysia } from 'elysia';
import { execFileSync } from 'child_process';
import { NotFoundError, ValidationError } from '../../middleware/error-handler';

/** Mounted under the `/themes` prefix by themes.ts. */
export const themeBranchesRoute = new Elysia().get('/branches', async (context) => {
  const { query } = context;
  const repositoryUrl = query.repositoryUrl as string | undefined;

  if (!repositoryUrl) {
    throw new ValidationError('repositoryUrl パラメータが必要です');
  }

  // Validate URL format. The trailing `.+` used to allow shell metacharacters
  // (" ; ` $ | &) through to a shell-string git command — a command-injection
  // sink reachable cross-site (GET bypasses the CSRF guard). Reject any
  // metacharacter, and run git via execFile (array args, no shell) below.
  if (
    !repositoryUrl.match(/^https?:\/\/.+\/.+\.git$|^https?:\/\/.+\/.+$/) ||
    /["'`;$|&<>\\\s]/.test(repositoryUrl)
  ) {
    throw new ValidationError('無効なリポジトリURLです');
  }

  try {
    // execFile (no shell): repositoryUrl is passed as a discrete argv element,
    // so metacharacters can never be interpreted even if the regex is loosened.
    const output = execFileSync('git', ['ls-remote', '--heads', repositoryUrl], {
      encoding: 'utf8',
      timeout: 10000, // 10 second timeout
      maxBuffer: 1024 * 1024, // 1MB buffer
    });

    // Parse output: format is "hash\trefs/heads/branch-name"
    const branches = output
      .trim()
      .split('\n')
      .filter((line) => line)
      .map((line) => {
        const match = line.match(/refs\/heads\/(.+)$/);
        return match ? match[1] : null;
      })
      .filter((branch): branch is string => branch !== null)
      .sort((a, b) => {
        // Sort: develop first, main second, master third, then alphabetically
        if (a === 'develop') return -1;
        if (b === 'develop') return 1;
        if (a === 'main') return -1;
        if (b === 'main') return 1;
        if (a === 'master') return -1;
        if (b === 'master') return 1;
        return a.localeCompare(b);
      });

    return {
      success: true,
      branches,
      count: branches.length,
    };
  } catch (error) {
    if (error instanceof Error) {
      // Check for common errors
      if (error.message.includes('not found') || error.message.includes('does not exist')) {
        throw new NotFoundError('リポジトリが見つかりません');
      }
      if (error.message.includes('timeout')) {
        throw new ValidationError('リポジトリへの接続がタイムアウトしました');
      }
      if (error.message.includes('Authentication failed')) {
        throw new ValidationError(
          '認証に失敗しました。プライベートリポジトリの場合は、SSH認証が必要です',
        );
      }
      throw new ValidationError(`ブランチ取得中にエラーが発生しました: ${error.message}`);
    }
    throw new ValidationError('ブランチ取得中に不明なエラーが発生しました');
  }
});
