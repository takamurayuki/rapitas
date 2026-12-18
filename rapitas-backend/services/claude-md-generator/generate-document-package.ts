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
import { applyFixedSections } from './claude-md-fixed-sections';
import {
  parseClaudeMd,
  parseDesign,
  parseRequirements,
  parseScaffold,
  type DesignFields,
} from './document-package-parse';
import type {
  ClaudeMdRequest,
  GenerateResult,
  ProjectContextInput,
  ScaffoldFile,
} from './document-package-prompt';
import { rejected, runStage } from './document-package-stages';
import { buildFallbackResponse } from './fallback-package';
import { scoreDocumentPackage } from './spec-score';

const log = createLogger('claude-md-generator:document-package');

/** Same bound /ai/chat's body schema puts on `message`. */
const MAX_MESSAGE_CHARS = 100_000;

// Must OUTLAST the per-call CLI cap (600s), otherwise this wins first and the
// real provider error ("Claude CLI timed out") never surfaces. It is the only
// time budget: each stage call is capped by what is left of it.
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

/** Options of {@link generateDocumentPackage}. */
export interface GenerateOptions {
  /** Takes one rate-limit slot; false when over the limit. / 制限超過なら false */
  allowAiCall: () => boolean;
  /** Deadline of the whole generation, overridable by tests. / 全体の上限（テスト用） */
  timeoutMs?: number;
  /** Clock, overridable by tests. / 時計（テスト用） */
  now?: () => number;
}

type PackageResult = GenerateResult & { degraded?: boolean; degradedReason?: string };

/** Marks a document in the user message so later stages read the earlier output whole. */
const withPrior = (base: string, ...parts: [title: string, text: string][]): string =>
  [base, ...parts.map(([title, text]) => `## ${title}\n${text}`)].join('\n\n');

/**
 * Generate the 4-document package for a chosen proposal, in four stages
 * (requirements → design + ADR → CLAUDE.md → scaffold). A failed stage is retried
 * once; if it still fails only that part is replaced by the template.
 *
 * @param body - Wizard answers and the proposal, unvalidated / ウィザードの回答と提案
 * @param options - Rate-limit gate, deadline and clock / 流量制限・上限時間・時計
 * @returns The documents, or the template with `degraded` set / 文書一式か代替の雛形
 * @throws {TypeError} When the body lacks what the message needs / 本文が不正な場合
 */
export async function generateDocumentPackage(
  body: ClaudeMdRequest,
  options: GenerateOptions,
): Promise<PackageResult> {
  const { allowAiCall, timeoutMs = OUTER_TIMEOUT_MS, now = Date.now } = options;
  const base = buildUserMessage(body);
  const template = buildFallbackResponse(body.proposal, body.plat, body.scale);
  // `degraded` + `degradedReason` ride along so the wizard can say the package
  // is a scaffold instead of presenting it as a finished spec.
  const wholeFallback = (reason: string): PackageResult => {
    // The fallback banner tells the user to look for this message in the logs.
    log.warn({ reason }, 'AI generation failed, falling back to mock data');
    return { ...template, degraded: true, degradedReason: reason };
  };

  // Order follows /ai/chat: schema bound first, so it takes no limiter slot.
  if (base.length > MAX_MESSAGE_CHARS) return wholeFallback(rejected('Validation error'));
  // One slot per generation: stages and retries must not take their own.
  if (!allowAiCall()) {
    return wholeFallback(rejected('リクエストが多すぎます。しばらくしてから再試行してください。'));
  }
  const deadline = now() + timeoutMs;

  const s1 = await runStage('requirements', base, parseRequirements, deadline, now);
  if (!s1.ok) return wholeFallback(s1.reason);
  const { requirements } = s1.value;
  const reqPart: [string, string] = ['確定済みの要件定義書', requirements];

  const replaced: string[] = [];
  const s2 = await runStage('design', withPrior(base, reqPart), parseDesign, deadline, now);
  const designFields: DesignFields = s2.ok
    ? s2.value
    : { design: template.design, adr: template.adr, tech_rationale: template.tech_rationale };
  if (!s2.ok) replaced.push(`設計書・ADR（${s2.reason}）`);
  const designPart: [string, string] = ['確定済みの設計書', designFields.design];

  const s3 = await runStage(
    'claude_md',
    withPrior(base, reqPart, designPart),
    parseClaudeMd,
    deadline,
    now,
  );
  const claudeMd = s3.ok ? s3.value.claude_md : template.claude_md;
  if (!s3.ok) replaced.push(`CLAUDE.md（${s3.reason}）`);

  const s4 = await runStage('scaffold', withPrior(base, designPart), parseScaffold, deadline, now);
  const scaffold: ScaffoldFile[] = s4.ok ? s4.value.scaffold : [];
  if (!s4.ok) replaced.push(`雛形（0ファイル。${s4.reason}）`);

  // NOTE: Scored once, after the merge — a template document next to AI ones
  // shows up as a consistency finding, which is the honest score.
  const { score, scoreCheckError } = scoreDocumentPackage(
    { requirements, design: designFields.design, adr: designFields.adr },
    scaffold.length,
  );
  const result: PackageResult = {
    tech_rationale: designFields.tech_rationale,
    score,
    ...(scoreCheckError !== undefined ? { scoreCheckError } : {}),
    requirements,
    design: designFields.design,
    adr: designFields.adr,
    scaffold,
    // Needs the scaffold, so it runs last; the template CLAUDE.md goes through it too.
    claude_md: applyFixedSections(claudeMd, scaffold),
  };
  if (replaced.length === 0) return result;

  const reason = `次の段階がテンプレートで代替されました: ${replaced.join('／')}`;
  log.warn({ reason }, 'AI generation failed, falling back to mock data');
  return { ...result, degraded: true, degradedReason: reason };
}
