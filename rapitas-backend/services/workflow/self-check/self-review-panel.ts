/**
 * self-review-panel
 *
 * The self-review as a panel (task 1587): four cheap reviewers, each with its
 * own lens, run side by side; a higher model bundles what they found; only
 * findings whose file and line exist in the worktree come back. Advisory only —
 * no verifier-eligibility tier rule, no jury seating, never decides pass/fail.
 * Does not limit how often it runs or store anything (self-review-once.ts).
 */
import { createLogger } from '../../../config/logger';
import {
  buildAggregatorPrompt,
  finalizeAggregation,
  parseAggregatorReply,
  type PanelCandidate,
  type PanelStats,
} from './self-review-aggregator';
import { checkLocation } from './self-review-evidence';
import {
  SELF_REVIEW_MODEL,
  runSelfReview,
  type SelfReviewFinding,
  type SelfReviewInput,
  type SelfReviewResult,
} from './self-review-runner';
import { getAggregatorModel } from '../../ai/model-tier-table/pinned-roles';

const log = createLogger('workflow:self-review-panel');

// Higher than the reviewers, lighter on the subscription limit than opus; resolved per call so a daily switch applies.
export { getAggregatorModel };
// NOTE: The aux CLI runs 2 calls at once, so the caller-side limits include
// waiting for a slot. 360s + 240s stays under the implementer's 900s wait.
export const PANEL_MEMBER_TIMEOUT_MS = 360_000;
export const PANEL_AGGREGATE_TIMEOUT_MS = 240_000;
/** Limit handed to the CLI itself, so a discarded late call still ends. */
export const PANEL_CLI_TIMEOUT_MS = 180_000;

/** The four lenses; each reviewer looks mainly through one of them. */
export const PANEL_LENSES = [
  {
    id: 'order',
    focus: '順番の入れ替わり（遅れて届く応答、同時実行、途中の割り込み）と、二重に起きること。',
  },
  {
    id: 'failure',
    focus: '読み取り・書き込み・外部呼び出しの失敗と、境目の値（空、0件、上限と下限）。',
  },
  { id: 'coverage', focus: '受入基準の網羅。基準ごとに、満たす変更とテストがあるか。' },
  {
    id: 'real',
    focus:
      '本物の呼び出し経路（差し替えなしで届くか）と、生成物・翻訳の追随。perspective は real_call を使う。',
  },
] as const;

/** Model call seam — `callClaudeCli` in production, a stub in tests. */
export type PanelModelCall = (model: string, prompt: string, timeoutMs: number) => Promise<string>;

/** How one lens reviewer ended. */
export interface PanelMember {
  lens: string;
  status: SelfReviewResult['status'];
  findings: number;
}

/** Everything one panel run produced. */
export interface PanelOutcome {
  status: SelfReviewResult['status'];
  members: PanelMember[];
  findings: SelfReviewFinding[];
  stats: PanelStats;
  diffTruncated: boolean;
  error?: string;
}

async function defaultModelCall(model: string, prompt: string, timeoutMs: number): Promise<string> {
  const { callClaudeCli } = await import('../../../utils/ai-client');
  const res = await callClaudeCli(
    model,
    [{ role: 'user', content: prompt }],
    undefined,
    4096,
    timeoutMs,
  );
  return res.content;
}

/** Resolve `'timeout'` when the call outlives the limit; a late reply is discarded. */
async function within(call: Promise<string>, limit: number): Promise<string | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), limit);
  });
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

const EMPTY_STATS: PanelStats = {
  candidates: 0,
  kept: 0,
  merged: 0,
  droppedByAggregator: 0,
  droppedByEvidence: 0,
};

/**
 * Run the lens reviewers, bundle their findings and keep the verifiable ones.
 * Never throws.
 *
 * @param input - Task, plan, criteria, line-numbered diff and worktree / 入力と worktree
 * @param deps - Model-call seam and time limits / モデル呼び出しと制限時間の差し替え
 * @returns Status, per-lens outcome, kept findings and stats / パネルの結果
 */
export async function runSelfReviewPanel(
  input: SelfReviewInput & { worktreePath: string },
  deps: {
    callModel?: PanelModelCall;
    memberTimeoutMs?: number;
    aggregateTimeoutMs?: number;
  } = {},
): Promise<PanelOutcome> {
  const call = deps.callModel ?? defaultModelCall;
  const base: Omit<PanelOutcome, 'status'> = {
    members: [],
    findings: [],
    stats: { ...EMPTY_STATS },
    diffTruncated: input.diffText.includes('[省略'),
  };
  try {
    const results = await Promise.all(
      PANEL_LENSES.map((lens) =>
        runSelfReview(
          { ...input, focus: lens.focus },
          {
            isOff: async () => false,
            timeoutMs: deps.memberTimeoutMs ?? PANEL_MEMBER_TIMEOUT_MS,
            callModel: (prompt) => call(SELF_REVIEW_MODEL, prompt, PANEL_CLI_TIMEOUT_MS),
          },
        ),
      ),
    );
    base.members = results.map((r, i) => ({
      lens: PANEL_LENSES[i]!.id,
      status: r.status,
      findings: r.findings.length,
    }));
    if (!results.some((r) => r.status === 'ok')) {
      const statuses = results.map((r) => r.status);
      const status = statuses.every((s) => s === 'timeout')
        ? 'timeout'
        : statuses.includes('model_failed')
          ? 'model_failed'
          : 'unparseable';
      return { ...base, status, error: results.find((r) => r.error)?.error };
    }
    const candidates: PanelCandidate[] = results
      .flatMap((r) => r.findings)
      .map((f, i) => ({ ...f, id: `c${i + 1}` }));
    if (candidates.length === 0) return { ...base, status: 'ok' };

    // 有効な束ね結果がなければ、どの候補も sources で参照されていない。
    const failed = {
      ...base,
      ...finalizeAggregation({ referenced: [], groups: [] }, candidates, []),
    };
    const reply = await within(
      call(
        getAggregatorModel(),
        buildAggregatorPrompt(candidates, input.diffText),
        PANEL_CLI_TIMEOUT_MS,
      ),
      deps.aggregateTimeoutMs ?? PANEL_AGGREGATE_TIMEOUT_MS,
    ).catch((err: unknown) => {
      log.warn({ err }, '[self-review-panel] aggregator call failed');
      return null;
    });
    // A failed bundling hands out nothing: raw findings are unverified by design.
    const parsed =
      reply === null || reply === 'timeout' ? null : parseAggregatorReply(reply, candidates);
    if (!parsed) return { ...failed, status: 'aggregation_failed' };
    const hashes = await Promise.all(
      parsed.groups.map((g) => checkLocation(input.worktreePath, g.finding.file, g.finding.line)),
    );
    return { ...base, status: 'ok', ...finalizeAggregation(parsed, candidates, hashes) };
  } catch (err) {
    log.warn({ err }, '[self-review-panel] panel failed — recorded, job goes on');
    return {
      ...base,
      status: 'model_failed',
      error: (err instanceof Error ? err.message : String(err)).slice(0, 400),
    };
  }
}
