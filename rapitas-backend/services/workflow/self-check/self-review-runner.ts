/**
 * self-review-runner
 *
 * One cheap advisory reviewer of the implementer's diff (task 1583): a call to
 * a small model with the same rubric, severity and scenario perspectives the
 * diff review uses (review-criteria/). self-review-panel.ts runs several with
 * different lenses. It never decides pass/fail and never throws — a model
 * failure, timeout, unparseable reply or `RAPITAS_AUX_AI=off` is recorded as a
 * status and the job goes on. Deliberately bypasses jury seating and
 * verifier-eligibility: the self-review is a second pair of eyes, not a gate.
 */
import { createLogger } from '../../../config/logger';
import {
  SCENARIO_PERSPECTIVES,
  buildScenarioRows,
  renderScenarioTable,
  renderSelfReviewCriteria,
  type ScenarioPerspective,
  type ScenarioRow,
} from '../../agents/verification/review-criteria';
import { normalizeFindingPath } from './self-review-evidence';

const log = createLogger('workflow:self-review');

/** Small subscription-CLI model — same path as diagnose-error.ts, no API charge. */
export const SELF_REVIEW_MODEL = 'claude-haiku-4-5-20251001';
/** Upper bound for the one call; the gate it runs beside takes minutes. */
export const SELF_REVIEW_TIMEOUT_MS = 180_000;
const MAX_FINDINGS = 30;
const MAX_TEXT = 400;

/** One finding the self-review returned, with the key a dismissal refers to. */
export interface SelfReviewFinding {
  key: string;
  perspective: ScenarioPerspective;
  scenarioId: string | null;
  severity: 'blocker' | 'major' | 'minor';
  criterion: string | null;
  summary: string;
  evidence: string;
  paths: string[];
  /** Cited location (task 1587); null when the reviewer gave none. */
  file?: string | null;
  line?: number | null;
  /** sha256 of `file` when the panel verified the location. */
  fileHash?: string;
}

/** Outcome of one self-review, attached to the verification job's finish event. */
export interface SelfReviewResult {
  status:
    | 'ok'
    | 'off'
    | 'model_failed'
    | 'timeout'
    | 'unparseable'
    | 'no_diff'
    // Task 1587 — panel states; see self-review-once.ts.
    | 'aggregation_failed'
    | 'save_failed'
    | 'panel_consumed'
    | 'carry_unavailable';
  model: string;
  findings: SelfReviewFinding[];
  scenarioRows: ScenarioRow[];
  /** Past review findings related to this task (task 1586); advisory, not table rows. */
  pastViewpoints?: string[];
  error?: string;
}

/** Inputs for one self-review. */
export interface SelfReviewInput {
  taskTitle: string;
  planContent?: string | null;
  acceptanceCriteria: string[];
  diffText: string;
  /** Past review findings related to this task, one line each (task 1586). */
  pastViewpoints?: string[];
  /** The lens this reviewer mainly looks through. */
  focus?: string;
}

/** Model call seam — `callClaudeCli` in production, a stub in tests. */
export type SelfReviewModelCall = (prompt: string, timeoutMs: number) => Promise<string>;

async function defaultModelCall(prompt: string, timeoutMs: number): Promise<string> {
  const { callClaudeCli } = await import('../../../utils/ai-client');
  const res = await callClaudeCli(
    SELF_REVIEW_MODEL,
    [{ role: 'user', content: prompt }],
    undefined,
    4096,
    timeoutMs,
  );
  return res.content;
}

async function auxAiOff(): Promise<boolean> {
  const { getAuxAiMode } = await import('../../../utils/ai-client');
  return getAuxAiMode() === 'off';
}

/**
 * The stable key of a finding: perspective, criterion and first path. Order
 * and wording of the reply do not change it, so a dismissal carries over to
 * the next run that reports the same thing.
 *
 * @param f - Finding fields / 指摘の項目
 * @returns `{perspective}|{criterion or -}|{first path or -}` / 指摘のキー
 */
export function findingKey(f: {
  perspective: string;
  criterion: string | null;
  paths: string[];
}): string {
  const criterion = f.criterion?.match(/\d+/)?.[0];
  return `${f.perspective}|${criterion ? `AC${criterion}` : '-'}|${f.paths[0] ?? '-'}`;
}

/**
 * Build the self-review prompt.
 *
 * @param input - Task, plan, criteria and diff / タスク・計画・受入条件・差分
 * @param rows - Scenario rows built from the criteria / 場面の行
 * @returns Prompt text / プロンプト本文
 */
export function buildSelfReviewPrompt(input: SelfReviewInput, rows: ScenarioRow[]): string {
  const ac = input.acceptanceCriteria.length
    ? input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '(明示的な受入基準なし)';
  const focus = input.focus ? `## 今回見る観点\n主にこの観点で確かめる: ${input.focus}\n\n` : '';
  const pastLines = (input.pastViewpoints ?? []).map((l) => `- ${l}\n`).join('');
  const past = pastLines
    ? `\n## 過去に指摘された観点（このタスクの変更範囲に関係するもの。差分が同じ指摘を受けないか確かめる）\n${pastLines}`
    : '';
  return `あなたは実装の担当の手伝いです。検証に出す前の差分を、差分のレビューと同じ基準で見て、抜けを指摘してください。合否は決めません。指摘は実装の担当が根拠を見て直すか捨てます。

## タスク
${input.taskTitle}

## 計画 (抜粋)
${(input.planContent ?? '').slice(0, 4000) || '(計画なし)'}

## 受入基準
${ac}

## 場面の表（受入基準ごとに各観点を当てる）
${renderScenarioTable(rows) || '(受入基準なし)'}
${past}
${renderSelfReviewCriteria()}

${focus}## 差分
\`\`\`diff
${input.diffText}
\`\`\`

## 出力（JSON オブジェクトのみ）
{"findings":[{"severity":"blocker"|"major"|"minor","perspective":"${SCENARIO_PERSPECTIVES.join('|')}","scenarioId":"AC1-main など","criterion":"受入基準N","summary":"何が抜けているか1文","evidence":"path/to/file.ts:42 か差分の引用","paths":["path/to/file.ts"],"file":"path/to/file.ts","line":42}]}
- \`file\` と \`line\` は指摘の根拠の場所。\`line\` は差分の行頭の番号（変更後のファイルの行番号）を使う。示せない指摘は書かない。
- 差分に根拠を示せる指摘だけを書く。問題がなければ findings は空配列。`;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim().slice(0, MAX_TEXT) : '';
}

// NOTE: Strict on purpose — parseInt would read `5abc` or `5e2` as a line.
function lineNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : /^[1-9]\d*$/.test(str(v)) ? Number(str(v)) : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Parse the model's reply leniently: a fenced or prefixed JSON object is fine,
 * missing fields fall back to defaults, and an unknown perspective becomes `main`.
 *
 * @param text - Raw model reply / モデルの応答
 * @returns Findings, or null when no JSON object with a findings array is found / 指摘（解析不能なら null）
 */
export function parseSelfReviewReply(text: string): SelfReviewFinding[] | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const raw = (parsed as { findings?: unknown }).findings;
  if (!Array.isArray(raw)) return null;
  const findings: SelfReviewFinding[] = [];
  for (const item of raw.slice(0, MAX_FINDINGS)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const summary = str(r.summary);
    if (!summary) continue;
    const perspective = (SCENARIO_PERSPECTIVES as readonly string[]).includes(str(r.perspective))
      ? (str(r.perspective) as ScenarioPerspective)
      : 'main';
    const severity = ['blocker', 'major', 'minor'].includes(str(r.severity))
      ? (str(r.severity) as SelfReviewFinding['severity'])
      : 'major';
    const paths = Array.isArray(r.paths) ? r.paths.map(str).filter(Boolean).slice(0, 5) : [];
    const criterion = str(r.criterion) || null;
    findings.push({
      key: findingKey({ perspective, criterion, paths }),
      perspective,
      scenarioId: str(r.scenarioId) || null,
      severity,
      criterion,
      summary,
      evidence: str(r.evidence),
      paths,
      file: normalizeFindingPath(str(r.file)) || null,
      line: lineNumber(r.line),
    });
  }
  return findings;
}

/**
 * Run the advisory self-review. Never throws.
 *
 * @param input - Task, plan, criteria and diff / タスク・計画・受入条件・差分
 * @param deps - Optional model-call seam and off switch / モデル呼び出しの差し替え
 * @returns The outcome with its scenario rows / 結果と場面の行
 */
export async function runSelfReview(
  input: SelfReviewInput,
  deps: {
    callModel?: SelfReviewModelCall;
    isOff?: () => Promise<boolean>;
    /** Time limit for the one call (default {@link SELF_REVIEW_TIMEOUT_MS}); tests shorten it. */
    timeoutMs?: number;
  } = {},
): Promise<SelfReviewResult> {
  const scenarioRows = buildScenarioRows(input.acceptanceCriteria);
  const base = { model: SELF_REVIEW_MODEL, scenarioRows, findings: [] as SelfReviewFinding[] };
  try {
    if (await (deps.isOff ?? auxAiOff)()) return { ...base, status: 'off' };
    if (!input.diffText.trim()) return { ...base, status: 'no_diff' };
    const call = deps.callModel ?? defaultModelCall;
    const limit = deps.timeoutMs ?? SELF_REVIEW_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), limit);
    });
    const reply = await Promise.race([
      call(buildSelfReviewPrompt(input, scenarioRows), limit),
      timeout,
    ]).finally(() => clearTimeout(timer));
    if (reply === 'timeout') return { ...base, status: 'timeout' };
    const findings = parseSelfReviewReply(reply);
    if (!findings) return { ...base, status: 'unparseable' };
    return { ...base, status: 'ok', findings };
  } catch (err) {
    log.warn({ err }, '[self-review] model call failed — recorded, job goes on');
    return {
      ...base,
      status: 'model_failed',
      error: (err instanceof Error ? err.message : String(err)).slice(0, MAX_TEXT),
    };
  }
}
