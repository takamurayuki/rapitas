/**
 * SetupThemeService
 *
 * Checks the required fields and relays the request to
 * /themes/setup-from-claude-md, which does the actual setup. Moved from the
 * Next.js route setup-theme; HTTP wiring lives in routes/ai/claude-md.
 */
import { createLogger } from '../../config/logger';
import {
  globalSelfFetch,
  selfBackendUrl,
  type SelfFetch,
  type ServiceReply,
} from './review-spec-service';

const log = createLogger('claude-md:setup-theme');

const RELAY_TIMEOUT_MS = 30_000;
/** Limit of one `git push` in the repository step. / リポジトリ作成時の push の上限 */
export const REPOSITORY_PUSH_TIMEOUT_MS = 120_000;
// The repository step adds four gh calls (version, auth, view, create; 120s each in gh-client)
// and the push on top of the ordinary setup.
const REPOSITORY_RELAY_TIMEOUT_MS = RELAY_TIMEOUT_MS + 4 * 120_000 + REPOSITORY_PUSH_TIMEOUT_MS;
const GENERIC_FAILURE = 'テーマの作成に失敗しました';

/** Replaceable collaborators of {@link setupTheme}. */
export interface SetupThemeDeps {
  fetch?: SelfFetch;
}

interface SetupThemeRequest {
  appName: string;
  claudeMd: string;
  /** Requirements doc, written to docs/requirements.md. / 要件定義書 */
  requirements?: string;
  /** Design doc, written to docs/design.md. / 設計書 */
  design?: string;
  /** Written to docs/adr/0001-architecture-decisions.md. / 技術選定記録 */
  adr?: string;
  /** Project skeleton; paths are validated by the setup route. / プロジェクト雛形 */
  scaffold?: Array<{ path: string; content: string }>;
  /** Repo-relative path of the agent guide. / エージェント指示ファイルの相対パス */
  agentFilePath?: string;
  /** Parent dir of the project; ~/Projects when omitted. / 出力先の親ディレクトリ */
  basePath?: string;
  description?: string;
  /** Theme category; 開発 when omitted. / テーマのカテゴリ */
  categoryId?: number;
  /** Also create a private GitHub repository. / 非公開リポジトリも作る */
  createRepository?: boolean;
}

/**
 * Create the project and theme for a generated specification.
 *
 * @param rawBody - Unparsed request body / 未解析の要求本文
 * @param deps - Test seams / テスト用の差し替え
 * @returns The setup route's reply, 400 for missing fields, or 500 / 状態と本文
 */
export async function setupTheme(
  rawBody: string,
  deps: SetupThemeDeps = {},
): Promise<ServiceReply> {
  const { fetch = globalSelfFetch } = deps;
  try {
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
    } = JSON.parse(rawBody) as SetupThemeRequest;

    if (!appName || !claudeMd) {
      return {
        status: 400,
        body: { success: false, error: 'アプリ名とCLAUDE.mdの内容は必須です' },
      };
    }

    log.info({ appName }, 'Setting up theme for app');

    const withRepository = createRepository === true;
    const init: RequestInit & { timeout?: false } = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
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
        ...(withRepository ? { createRepository: true } : {}),
      }),
      signal: AbortSignal.timeout(withRepository ? REPOSITORY_RELAY_TIMEOUT_MS : RELAY_TIMEOUT_MS),
      // Bun's own fetch deadline (about 5 minutes) is shorter than the repository step's.
      ...(withRepository ? { timeout: false as const } : {}),
    };
    const response = await fetch(`${selfBackendUrl()}/themes/setup-from-claude-md`, init);

    const data = (await response.json()) as { message?: string; code?: unknown };

    if (!response.ok) {
      log.error({ data }, 'setup-from-claude-md failed');
      return {
        status: response.status,
        body: {
          success: false,
          error: data.message || GENERIC_FAILURE,
          // Lets the wizard show a localized reason (e.g. category_required).
          ...(typeof data.code === 'string' ? { code: data.code } : {}),
        },
      };
    }

    log.info({ data }, 'Theme setup successful');
    return { status: 200, body: data };
  } catch (error) {
    log.error({ err: error }, 'Error in setup-theme');
    return {
      status: 500,
      body: { success: false, error: error instanceof Error ? error.message : GENERIC_FAILURE },
    };
  }
}
