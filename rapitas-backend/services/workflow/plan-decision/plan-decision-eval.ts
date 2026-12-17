/**
 * plan-decision-eval
 *
 * Loads the 34 recorded plan-decision answers and reads the stored baseline
 * judge replies against them. Never calls a model: replies were captured once by
 * scripts/plan-decision/capture-judge-replies.ts. Not used in production.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OperatorDecision } from './operator-decisions';
import { parseJudgeReply } from './plan-decision-judge';

const DIR = join(import.meta.dir, '__fixtures__');

/** One supervisor answer with the plan, decisions and conflicts it was about. */
export interface EvalCase {
  taskId: number;
  /** `tune` may be looked at while adjusting the prompt; `validation` only once, at the end. / 調整用か検証用か */
  split: 'tune' | 'validation';
  answeredAt: string;
  selectedKey: 'keep' | 'revise';
  answerText: string;
  planHash: string;
  recordedConflicts: { decisionId: string; decisionQuote: string; planQuote: string }[];
  decisions: OperatorDecision[];
  plan: string;
}

/** A stored judge reply for case `index`. */
export interface EvalReply {
  index: number;
  taskId: number;
  phase: 'baseline' | 'after';
  source: 'recorded' | 'captured_baseline' | 'captured_after';
  reply?: string;
  captureFailed?: boolean;
  capturedAt?: string;
  model?: string;
}

/**
 * Split by a rule fixed before any reply was read: per answer kind, ascending
 * taskId (ties by answeredAt, then file order), odd position = tune, even = validation.
 */
export function assignSplits(
  cases: { taskId: number; answeredAt: string; selectedKey: string }[],
): ('tune' | 'validation')[] {
  const out: ('tune' | 'validation')[] = [];
  for (const kind of ['keep', 'revise']) {
    const order = cases
      .map((c, index) => ({ c, index }))
      .filter((x) => x.c.selectedKey === kind)
      .sort(
        (a, b) =>
          a.c.taskId - b.c.taskId ||
          a.c.answeredAt.localeCompare(b.c.answeredAt) ||
          a.index - b.index,
      );
    order.forEach((x, position) => {
      out[x.index] = position % 2 === 0 ? 'tune' : 'validation';
    });
  }
  return out;
}

/**
 * 測定時に保存した split をそのまま読み込む。assignSplits は照合にだけ使う。
 * @param read - 評価データの JSON を返す読み取り処理
 */
export function loadEvalCases(
  read = () => readFileSync(join(DIR, 'plan-decision-cases.json'), 'utf8'),
): EvalCase[] {
  const raw = JSON.parse(read()) as {
    cases: (Omit<EvalCase, 'decisions'> & {
      decisions: (Omit<OperatorDecision, 'decidedAt'> & { decidedAt?: string })[];
    })[];
  };
  return raw.cases.map((c) => ({
    ...c,
    decisions: c.decisions.map((d) => ({
      ...d,
      decidedAt: d.decidedAt ? new Date(d.decidedAt) : undefined,
    })) as OperatorDecision[],
  }));
}

/** Replies captured after the judge was fixed. */
export function loadAfterReplies(): EvalReply[] {
  return JSON.parse(
    readFileSync(join(DIR, 'plan-decision-eval-replies.json'), 'utf8'),
  ) as EvalReply[];
}

export type Verdict = 'conflict' | 'consistent' | 'indeterminate';

/** Reads one stored reply and says what the judge under evaluation concludes. */
export type JudgeFn = (c: EvalCase, reply: EvalReply) => Verdict;

/**
 * The judge that stays in the code: the production parser, run on a stored reply.
 * No model is called; the machine checks (quotes, kinds) are the production ones.
 */
export const heldJudge: JudgeFn = (c, reply) =>
  parseJudgeReply(reply.reply ?? '', c.plan, c.decisions).result;

/**
 * Replies must belong to the case at their index: same taskId and the split the
 * case is assigned. A swapped case or a stale reply is an error, not a silent mix.
 *
 * @param cases - Loaded cases. / ケース
 * @param replies - Stored replies. / 保存応答
 * @throws {Error} A reply points at a different case or split. / 応答とケースの不一致
 */
export function assertRepliesMatchCases(cases: EvalCase[], replies: EvalReply[]): void {
  for (const r of replies) {
    const c = cases[r.index];
    const stored = (r as EvalReply & { split?: string }).split;
    if (!c || c.taskId !== r.taskId || (stored !== undefined && stored !== c.split)) {
      throw new Error(
        `reply ${r.index}/${r.phase} does not match its case (task ${r.taskId}, split ${stored})`,
      );
    }
  }
}

/** Verdict per case for one phase; a missing or failed capture is its own state. */
export function replay(
  cases: EvalCase[],
  replies: EvalReply[],
  phase: 'baseline' | 'after',
  judge: JudgeFn = heldJudge,
): (Verdict | 'capture_failed')[] {
  assertRepliesMatchCases(cases, replies);
  return cases.map((c, index) => {
    const r = replies.find((x) => x.index === index && x.phase === phase);
    return !r || r.captureFailed ? 'capture_failed' : judge(c, r);
  });
}

/**
 * Counts used in verify.md, per split, for the baseline replies.
 *
 * @param cases - Loaded cases. / ケース
 * @param replies - Stored replies. / 保存応答
 * @param judge - Judge applied to each reply (default: the one in the code). / 判定の関数
 */
export function measure(cases: EvalCase[], replies: EvalReply[], judge: JudgeFn = heldJudge) {
  const verdicts = replay(cases, replies, 'baseline', judge);
  const rows = cases.map((c, i) => ({ key: c.selectedKey, split: c.split, baseline: verdicts[i] }));
  const n = (key: string, split: string, f: (r: (typeof rows)[number]) => boolean) =>
    rows.filter((r) => r.key === key && r.split === split && f(r)).length;
  const per = (split: 'tune' | 'validation') => ({
    keep: n('keep', split, () => true),
    revise: n('revise', split, () => true),
    keepBaselineConflict: n('keep', split, (r) => r.baseline === 'conflict'),
    reviseBaselineConflict: n('revise', split, (r) => r.baseline === 'conflict'),
  });
  return {
    tune: per('tune'),
    validation: per('validation'),
    baselineFailed: rows.filter((r) => r.baseline === 'capture_failed').length,
    rows,
  };
}

/**
 * Validation revise cases a judge lets through after the fix: anything that is
 * not a conflict, including a failed or missing capture.
 *
 * @param judge - Judge under evaluation, supplied by the caller. / 評価対象の判定
 * @returns taskIds of the missed cases. / 見逃した taskId
 */
export function validationReviseMissed(
  cases: EvalCase[],
  replies: EvalReply[],
  judge: JudgeFn,
): number[] {
  const verdicts = replay(cases, replies, 'after', judge);
  return cases.flatMap((c, i) =>
    c.split === 'validation' && c.selectedKey === 'revise' && verdicts[i] !== 'conflict'
      ? [c.taskId]
      : [],
  );
}

/** Fields of the stored reply that name how it was taken. */
export interface ReplyMeta {
  model?: string;
  cliAlias?: string;
}

/**
 * Validate capture-script arguments. A missing model once let a wrong model skew
 * the measurement, so it is an error rather than a default.
 *
 * @param args - `--name value` pairs. / 引数
 * @returns Parsed arguments. / 解析結果
 * @throws {Error} Missing model or an unknown phase / split. / 不正な引数
 */
export function parseCaptureArgs(args: Record<string, string | undefined>) {
  const { model, phase } = args;
  const split = args.split ?? 'all';
  if (!model) throw new Error('--model is required (a wrong model once skewed the measurement)');
  if (phase !== 'baseline' && phase !== 'after') throw new Error('--phase baseline|after');
  if (!['tune', 'validation', 'all'].includes(split))
    throw new Error('--split tune|validation|all');
  return { model, phase, split: split as 'tune' | 'validation' | 'all' };
}

/**
 * A validation `after` is taken once only; refuse when one is already stored.
 *
 * @param cases - Evaluation cases. / 評価ケース
 * @param stored - Replies already saved. / 保存済み応答
 * @throws {Error} A validation after already exists. / 検証用の after が既にある
 */
export function assertValidationAfterNotTaken(
  cases: Pick<EvalCase, 'split'>[],
  stored: { index: number; phase: string }[],
): void {
  if (stored.some((r) => r.phase === 'after' && cases[r.index]?.split === 'validation')) {
    throw new Error('validation after was already captured; it is taken once only');
  }
}

/** Why a case cannot be replayed, or null when it can. */
export function unreplayableReason(
  c: Pick<EvalCase, 'plan' | 'decisions'>,
): 'plan_version_missing' | 'decisions_missing' | null {
  if (!c.plan) return 'plan_version_missing';
  if (c.decisions.length === 0) return 'decisions_missing';
  return null;
}

/** Counts of unreplayable cases per reason code. */
export function countUnreplayable(cases: Pick<EvalCase, 'plan' | 'decisions'>[]) {
  const out = { plan_version_missing: 0, decisions_missing: 0 };
  for (const c of cases) {
    const reason = unreplayableReason(c);
    if (reason) out[reason]++;
  }
  return out;
}

/**
 * Decide whether a judge change may enter the diff (acceptance condition 3).
 *
 * @param f - Validation-split figures. / 検証用の値
 * @returns `adopt` only when every validation revise stays a conflict and the
 *   validation keep conflicts fell below a non-zero baseline; otherwise `hold`. / 採用か据え置き
 */
export function decideAdoption(f: {
  validationRevise: number;
  validationReviseMissed: number;
  keepBaselineConflict: number;
  keepAfterConflict: number;
}): 'adopt' | 'hold' {
  if (f.validationRevise === 0 || f.validationReviseMissed > 0) return 'hold';
  if (f.keepBaselineConflict === 0 || f.keepAfterConflict >= f.keepBaselineConflict) return 'hold';
  return 'adopt';
}
