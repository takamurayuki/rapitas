/**
 * theme-setup-repository
 *
 * Optional last step of the theme setup: creates a private GitHub repository for the new project,
 * pushes develop and records the URL on the theme. Never throws, so the theme survives any
 * failure. Never creates a public repository, never overwrites, force-pushes or deletes one.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { runGhCommand, isGhAvailable, isAuthenticated } from '../../services/github/gh-client';
import { runGitCommand } from '../../services/github/git-exec';
import { parseOwnerRepo } from '../../services/github/owner-repo';
import { maskStringValue } from '../../services/observability/decision-trace/mask';
import { REPOSITORY_PUSH_TIMEOUT_MS } from '../../services/claude-md/setup-theme-service';

const log = createLogger('themes:setup-repository');

const DETAIL_MAX_LENGTH = 300;

const REASONS = {
  name_exists: '同じ名前のリポジトリがあるため作らなかった',
  invalid_name: 'フォルダの名前は GitHub のリポジトリ名に使えません',
  gh_unavailable: 'gh コマンドが見つかりません',
  gh_unauthenticated: 'gh にログインしていません',
  lookup_failed: '同じ名前のリポジトリがあるかを確認できませんでした',
  create_failed: 'リポジトリの作成に失敗しました',
  push_failed: 'develop の push に失敗しました。リポジトリが残っている可能性があります',
  url_save_failed: 'URL の保存に失敗しました。リポジトリが残っている可能性があります',
} as const;

type ReasonCode = keyof typeof REASONS;
type FailureStatus = 'exists' | 'failed' | 'leftover';

/** Outcome of the repository step, returned to the screen as `repository`. */
export type SetupRepositoryResult =
  | { status: 'created'; url: string }
  | { status: FailureStatus; code: ReasonCode; reason: string; detail?: string };

/** Input of {@link setupThemeRepository}. */
export interface SetupRepositoryRequest {
  themeId: number;
  /** Folder created for the project. / 作成したプロジェクトのフォルダ */
  projectPath: string;
  /** Folder name, used as the repository name unchanged. / リポジトリ名にするフォルダ名 */
  repoName: string;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Removes credentials from a command error and caps its length. */
function maskDetail(error: unknown): string {
  const stripped = messageOf(error)
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/\/\/[^\s/@]+@/g, '//[REDACTED]@');
  return maskStringValue(stripped).masked.slice(0, DETAIL_MAX_LENGTH);
}

function stop(status: FailureStatus, code: ReasonCode, error?: unknown): SetupRepositoryResult {
  const detail = error === undefined ? undefined : maskDetail(error);
  log.warn({ code, detail }, 'Repository setup did not finish');
  return { status, code, reason: REASONS[code], ...(detail ? { detail } : {}) };
}

// GitHub would silently rewrite other characters, leaving a repository under a different name.
const isUsableName = (name: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(name) && /[A-Za-z0-9]/.test(name);

/**
 * Creates the private repository, pushes develop and saves the URL on the theme.
 *
 * @param req - Theme, project folder and repository name / テーマ・フォルダ・リポジトリ名
 * @returns The created URL, or why it was not set up / 作成した URL か、設定できなかった理由
 */
export async function setupThemeRepository(
  req: SetupRepositoryRequest,
): Promise<SetupRepositoryResult> {
  const { themeId, projectPath, repoName } = req;
  if (!isUsableName(repoName)) return stop('failed', 'invalid_name');
  if (!(await isGhAvailable())) return stop('failed', 'gh_unavailable');
  if (!(await isAuthenticated())) return stop('failed', 'gh_unauthenticated');

  try {
    await runGhCommand(['repo', 'view', repoName, '--json', 'name'], projectPath, {
      skipLog: true,
    });
    return stop('exists', 'name_exists');
  } catch (error) {
    // Only a confirmed "no such repository" may lead to creation.
    if (!/Could not resolve to a Repository/i.test(messageOf(error))) {
      return stop('failed', 'lookup_failed', error);
    }
  }

  try {
    await runGhCommand(
      ['repo', 'create', repoName, '--private', `--source=${projectPath}`, '--remote=origin'],
      projectPath,
      { skipLog: true },
    );
  } catch (error) {
    // Someone else may have taken the name between the lookup and the creation.
    return /Name already exists/i.test(messageOf(error))
      ? stop('exists', 'name_exists')
      : stop('failed', 'create_failed', error);
  }

  try {
    await runGitCommand(['push', '-u', 'origin', 'develop'], projectPath, {
      skipLog: true,
      timeoutMs: REPOSITORY_PUSH_TIMEOUT_MS,
    });
  } catch (error) {
    return stop('leftover', 'push_failed', error);
  }

  try {
    const remote = await runGitCommand(['remote', 'get-url', 'origin'], projectPath, {
      skipLog: true,
    });
    const ownerRepo = parseOwnerRepo(remote);
    if (!ownerRepo) return stop('leftover', 'url_save_failed', `unexpected remote: ${remote}`);
    const url = `https://github.com/${ownerRepo.owner}/${ownerRepo.repo}`;
    await prisma.theme.update({ where: { id: themeId }, data: { repositoryUrl: url } });
    return { status: 'created', url };
  } catch (error) {
    return stop('leftover', 'url_save_failed', error);
  }
}
