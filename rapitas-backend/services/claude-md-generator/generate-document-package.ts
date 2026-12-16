/**
 * GenerateDocumentPackage
 *
 * Builds the document-package message, calls the model and shapes the answer of
 * the generate-claude-md window, including the fallback and its reason. Moved
 * from the Next.js route of the same name, which asked through POST /ai/chat;
 * the limits and reason texts of that hop are reproduced here.
 * NOT responsible for HTTP wiring (routes/ai/claude-md-generator).
 */
import { createLogger } from '../../config/logger';
import { sendAIMessage } from '../../utils/ai-client';
import {
  type ClaudeMdRequest,
  type GenerateResult,
  type ProjectContextInput,
  type ScaffoldFile,
  systemPrompt,
} from './document-package-prompt';
import { buildFallbackResponse } from './fallback-package';
import { scoreDocumentPackage } from './spec-score';

const log = createLogger('claude-md-generator:document-package');

/** Same bound /ai/chat's body schema puts on `message`. */
const MAX_MESSAGE_CHARS = 100_000;

// NOTE: Measured on 2026-10-08: the four documents take 155s on Sonnet
// uncontended, but 449s when another CLI call was running against the same
// subscription, so the cap is the provider's own ceiling (600s).
const CLI_TIMEOUT_MS = 600_000;

// Must OUTLAST the CLI cap, otherwise this wins first and the real provider
// error ("Claude CLI timed out") never surfaces.
const OUTER_TIMEOUT_MS = 620_000;

/** Japanese labels for the elicited facts, as the model reads them. */
const CONTEXT_LABELS: Record<keyof ProjectContextInput, string> = {
  users: '想定ユーザー数',
  latency: 'レイテンシ要求',
  availability: '可用性要求',
  budget: '予算感',
  deadline: '期限',
  team: '開発体制',
  assets: '既存資産',
  success: '成功の定義',
  domainRules: '業務ルール・法令',
};

/**
 * Render the elicited facts, naming the blanks explicitly.
 *
 * NOTE: Unanswered fields are listed as 未確認 rather than omitted. Dropping
 * them lets the model fill the silence with an invented figure, which is how a
 * number nobody asked for ends up deciding the architecture; naming them makes
 * the prompt's "record it as an assumption" rule applicable.
 *
 * @param context - Elicited facts, possibly absent / ヒアリング結果（無い場合あり）
 * @returns A block to append to the user message / ユーザーメッセージに足すブロック
 */
export function renderContext(context: ProjectContextInput | undefined): string {
  const keys = Object.keys(CONTEXT_LABELS) as (keyof ProjectContextInput)[];
  const lines = keys.map((k) => {
    const v = context?.[k]?.trim();
    return `- ${CONTEXT_LABELS[k]}: ${v ? v : '未確認'}`;
  });
  return `\n\n## ヒアリング結果（空欄=未確認。創作せず「前提と未決事項」に記載すること）\n${lines.join('\n')}`;
}

/**
 * Render the previous round's answers, when regenerating after a review.
 *
 * @param answers - Free-text answers, possibly absent / 回答（無い場合あり）
 * @returns A block to append, or '' / 追記ブロック、無ければ空文字
 */
export function renderReviewAnswers(answers: string | undefined): string {
  const text = answers?.trim();
  if (!text) return '';
  return `\n\n## 前回の生成に対するユーザーの回答（反映し、確定した事項は未決事項から外すこと）\n${text}`;
}

function buildUserMessage(body: ClaudeMdRequest): string {
  const { genre, subs, elems, plat, scale, prio, proposal, context, reviewAnswers } = body;
  return `
アプリ名: ${proposal.name}
コンセプト: ${proposal.concept}
ジャンル: ${genre} / ${subs}
追加機能: ${elems}
プラットフォーム: ${plat}
規模: ${scale}
優先事項: ${prio}
独自機能: ${proposal.unique}
技術ヒント: ${proposal.tech_hint?.join('、') || ''}
${renderContext(context)}${renderReviewAnswers(reviewAnswers)}
`.trim();
}

/**
 * Keep only well-shaped skeleton entries. Paths are NOT validated here — the
 * backend writer owns that and is the single place it can be trusted — but a
 * malformed array must not reach it as `undefined.path`.
 */
function acceptScaffold(raw: unknown): ScaffoldFile[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (f): f is ScaffoldFile =>
      !!f &&
      typeof (f as ScaffoldFile).path === 'string' &&
      (f as ScaffoldFile).path.trim().length > 0 &&
      typeof (f as ScaffoldFile).content === 'string',
  );
}

/**
 * Parse the AI JSON envelope into the document package, tolerating code fences
 * and surrounding prose. / コードフェンスや前後の文章を許容してJSONを抽出する。
 */
function parseAIResponse(content: string): GenerateResult | null {
  let cleaned = content.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
  cleaned = cleaned.trim();

  const accept = (parsed: Record<string, unknown>): GenerateResult | null => {
    if (typeof parsed.claude_md !== 'string' || !parsed.claude_md) return null;
    const requirements = typeof parsed.requirements === 'string' ? parsed.requirements : '';
    const design = typeof parsed.design === 'string' ? parsed.design : '';
    // Missing `adr` is tolerated rather than rejected: a model that produced
    // three good documents and dropped the fourth is still worth shipping,
    // and the empty tab is visible in the wizard.
    const adr = typeof parsed.adr === 'string' ? parsed.adr : '';
    const scaffold = acceptScaffold(parsed.scaffold);
    // NOTE: parsed.score is deliberately ignored — the score comes from the
    // consistency check, not the model's self-assessment.
    const { score, scoreCheckError } = scoreDocumentPackage(
      { requirements, design, adr },
      scaffold.length,
    );
    return {
      tech_rationale: typeof parsed.tech_rationale === 'string' ? parsed.tech_rationale : '',
      score,
      ...(scoreCheckError !== undefined ? { scoreCheckError } : {}),
      requirements,
      design,
      adr,
      scaffold,
      claude_md: parsed.claude_md,
    };
  };

  try {
    return accept(JSON.parse(cleaned));
  } catch {
    const jsonMatch = cleaned.match(/\{[\s\S]*"claude_md"[\s\S]*\}/);
    if (jsonMatch) {
      try {
        return accept(JSON.parse(jsonMatch[0]));
      } catch {
        // Fall through
      }
    }
  }
  return null;
}

/** Options of {@link generateDocumentPackage}. */
export interface GenerateOptions {
  /** Takes one rate-limit slot; false when over the limit. / 制限超過なら false */
  allowAiCall: () => boolean;
  /** Outer deadline, overridable by tests. / 外側の上限（テスト用） */
  timeoutMs?: number;
}

type Attempt = { parsed: GenerateResult } | { reason: string };

const rejected = (detail: string): Attempt => ({
  reason: `バックエンドがエラーを返しました: ${detail}`,
});

/** Ask the model once. Never rejects, so a late failure stays handled. */
async function askModel(userMessage: string): Promise<Attempt> {
  let content: string;
  try {
    const response = await sendAIMessage({
      provider: 'claude',
      // NOTE: Must be requested explicitly. An unspecified model maps to Haiku
      // for aux calls, too light for weighing the ADR trade-offs. A full model
      // id so the API-mode provider resolves it too.
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: userMessage }],
      systemPrompt,
      timeoutMs: CLI_TIMEOUT_MS,
    });
    content = response.content;
  } catch (error) {
    log.error({ err: error }, 'AI Chat Error');
    return rejected(error instanceof Error ? error.message : 'AIとの通信中にエラーが発生しました');
  }
  if (!content) return rejected('unknown');
  const parsed = parseAIResponse(content);
  return parsed ? { parsed } : { reason: 'AIの応答を4文書JSONとして解釈できませんでした' };
}

async function attemptGeneration(userMessage: string, options: GenerateOptions): Promise<Attempt> {
  const { allowAiCall, timeoutMs = OUTER_TIMEOUT_MS } = options;
  // Order follows /ai/chat: schema bound first, so it takes no limiter slot.
  if (userMessage.length > MAX_MESSAGE_CHARS) return rejected('Validation error');
  if (!allowAiCall()) {
    return rejected('リクエストが多すぎます。しばらくしてから再試行してください。');
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Attempt>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({ reason: 'AI呼び出しが失敗しました: The operation was aborted due to timeout' }),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([askModel(userMessage), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generate the 4-document package for a chosen proposal.
 *
 * @param body - Wizard answers and the proposal, unvalidated / ウィザードの回答と提案
 * @param options - Rate-limit gate and deadline / 流量制限と上限時間
 * @returns The documents, or the fallback scaffold with `degraded` set / 文書一式か代替の雛形
 * @throws {TypeError} When the body lacks what the message needs / 本文が不正な場合
 */
export async function generateDocumentPackage(
  body: ClaudeMdRequest,
  options: GenerateOptions,
): Promise<GenerateResult & { degraded?: boolean; degradedReason?: string }> {
  const userMessage = buildUserMessage(body);
  const attempt = await attemptGeneration(userMessage, options);
  if ('parsed' in attempt) return attempt.parsed;

  // The fallback banner tells the user to look for this message in the logs.
  log.warn({ reason: attempt.reason }, 'AI generation failed, falling back to mock data');
  // `degraded` + `degradedReason` ride along so the wizard can say the package
  // is a scaffold instead of presenting it as a finished spec.
  return {
    ...buildFallbackResponse(body.proposal, body.plat, body.scale),
    degraded: true,
    degradedReason: attempt.reason,
  };
}
