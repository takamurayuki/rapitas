/**
 * theme-setup-route
 *
 * `POST /themes/setup-from-claude-md`: creates the project folder, its git repository, the theme
 * and, on request, a private GitHub repository, then starts the scaffold check and the first requirement intake without waiting.
 * Not responsible for the other theme CRUD routes (themes.ts, which mounts this one).
 */
import { Elysia } from 'elysia';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { prisma } from '../../config/database';
import { themeSchema } from '../../schemas/theme.schema';
import { ValidationError } from '../../middleware/error-handler';
import { resolveThemeCategory } from './theme-category-resolver';
import { writeScaffoldDocs } from './scaffold-docs-writer';
import { setupThemeRepository } from './theme-setup-repository';
import type { ScaffoldFile } from './scaffold-project-writer';
import { launchScaffoldCheck } from '../../services/organization/scaffold-check-launcher';
import { launchRequirementIntakeForTheme } from '../../services/scheduling/requirement-intake-theme-trigger';

/** Mounted under the `/themes` prefix by themes.ts. */
export const themeSetupRoute = new Elysia().post(
  '/setup-from-claude-md',
  async (context) => {
    const { body, set } = context;
    // categoryId: target category; omitted falls back per theme-category-resolver.
    const {
      appName,
      claudeMd,
      requirements,
      design,
      adr,
      scaffold,
      agentFilePath,
      basePath,
      description,
      categoryId,
      createRepository,
    } = body as {
      appName: string;
      claudeMd: string;
      requirements?: string;
      design?: string;
      adr?: string;
      scaffold?: ScaffoldFile[];
      agentFilePath?: string;
      basePath?: string;
      description?: string;
      categoryId?: number;
      createRepository?: boolean;
    };
    // Set only for a folder this call created: cleanup must never remove anything else.
    let createdPath: string | null = null;

    try {
      // See theme-category-resolver for the fallback order. Resolved BEFORE any
      // filesystem/git work so a rejection does not leave an orphan project folder.
      const resolved = await resolveThemeCategory(prisma.category, categoryId);
      if (!resolved.ok) {
        set.status = 400;
        return { success: false, error: resolved.error, code: resolved.code };
      }

      // NOTE: Sanitize app name to create folder name — supports ASCII, Japanese, and mixed names.
      // First try ASCII-only kebab-case; if that yields empty, keep Unicode characters.
      const asciiName = appName
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');

      const sanitizedAppName =
        asciiName ||
        appName
          .trim()
          .replace(/[\s　]+/g, '-')
          .replace(/[\\/:*?"<>|]/g, '')
          .replace(/-+/g, '-')
          .replace(/^-+|-+$/g, '');

      // `.` and `..` would point the project at the base folder or above it.
      if (!sanitizedAppName || sanitizedAppName === '.' || sanitizedAppName === '..') {
        throw new ValidationError('アプリ名から有効なフォルダ名を生成できませんでした');
      }

      // Determine base path (default to user home Projects folder)
      const defaultBasePath = path.join(os.homedir(), 'Projects');

      const projectBasePath = basePath || defaultBasePath;
      const projectPath = path.join(projectBasePath, sanitizedAppName);

      // Check if directory already exists
      if (fs.existsSync(projectPath)) {
        throw new ValidationError(`フォルダ「${sanitizedAppName}」は既に存在します`);
      }

      // Create directory
      fs.mkdirSync(projectBasePath, { recursive: true });
      // NOTE: Not recursive on purpose — it fails if the folder appeared since the check above.
      fs.mkdirSync(projectPath);
      createdPath = projectPath;

      // Initialize git repository
      try {
        execSync('git init', { cwd: projectPath, stdio: 'pipe' });
      } catch {
        throw new ValidationError('Git リポジトリの初期化に失敗しました');
      }

      // Write the agent guide to the path that matches the user's primary
      // agent (Claude Code → .claude/CLAUDE.md, others → AGENTS.md, etc.).
      // NOTE: reject path traversal — the path is normally from a fixed FE
      // list, but never trust client input to escape the project directory.
      const agentRelPath = (agentFilePath && agentFilePath.trim()) || '.claude/CLAUDE.md';
      const agentAbsPath = path.resolve(projectPath, agentRelPath);
      if (path.isAbsolute(agentRelPath) || !agentAbsPath.startsWith(projectPath + path.sep)) {
        throw new ValidationError('不正なエージェントファイルパスです');
      }
      fs.mkdirSync(path.dirname(agentAbsPath), { recursive: true });
      fs.writeFileSync(agentAbsPath, claudeMd, 'utf8');

      // NOTE: Write human-readable requirements/design docs to docs/ so an AI
      // agent (and humans) have the full implementation package in the repo.
      writeScaffoldDocs(projectPath, { requirements, design, adr, scaffold });

      // Make initial commit and create develop branch
      try {
        execSync('git add .', { cwd: projectPath, stdio: 'pipe' });
        execSync('git commit -m "chore: scaffold project with spec docs and CLAUDE.md"', {
          cwd: projectPath,
          stdio: 'pipe',
        });
      } catch (error) {
        // NOTE: git commit fails when user.name/user.email is not configured globally
        const msg = error instanceof Error ? error.message : String(error);
        throw new ValidationError(
          `初期コミットの作成に失敗しました。gitのuser.name/user.emailが設定されているか確認してください: ${msg}`,
        );
      }

      // NOTE: Create develop branch following Git-flow convention — theme.defaultBranch is 'develop'
      try {
        execSync('git branch develop', { cwd: projectPath, stdio: 'pipe' });
        execSync('git checkout develop', { cwd: projectPath, stdio: 'pipe' });
      } catch {
        // NOTE: Non-fatal — develop branch creation can fail if default branch is already 'develop'
      }

      // Create theme record
      const theme = await prisma.theme.create({
        data: {
          name: appName,
          description: description || `${appName}プロジェクトのテーマ`,
          categoryId: resolved.category.id,
          isDevelopment: resolved.isDevelopment,
          workingDirectory: projectPath,
          defaultBranch: 'develop',
        },
        include: { category: true },
      });

      createdPath = null; // the theme now points at the folder, so it is kept from here on
      const repository =
        createRepository === true
          ? await setupThemeRepository({
              themeId: theme.id,
              projectPath,
              repoName: sanitizedAppName,
            })
          : undefined;

      launchScaffoldCheck(projectPath); // not awaited: the response must not wait for install
      launchRequirementIntakeForTheme(theme.id); // not awaited, never throws

      return {
        success: true,
        theme:
          repository?.status === 'created' ? { ...theme, repositoryUrl: repository.url } : theme,
        ...(repository ? { repository } : {}),
        projectPath,
        message: 'テーマとプロジェクトディレクトリが正常に作成されました',
      };
    } catch (error) {
      if (createdPath) {
        try {
          fs.rmSync(createdPath, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }

      if (error instanceof ValidationError) {
        throw error;
      } else {
        throw new ValidationError(
          error instanceof Error ? error.message : 'テーマ作成中にエラーが発生しました',
        );
      }
    }
  },
  {
    body: themeSchema.setupFromClaudeMd,
  },
);
