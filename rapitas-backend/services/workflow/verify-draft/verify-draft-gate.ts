/**
 * verify-draft-gate
 *
 * Gate-side glue. Runs the new method (draft + criteria reconciliation)
 * independently of the existing validator, records both verdicts as a shadow
 * run, and folds the new method's rejections into the result only once the
 * promotion criteria are met. It only ever makes a result stricter.
 */
import { isVerifyDraftEnabled, isVerifyDraftShadowEnabled } from './verify-draft-config';
import { buildVerifyDraft, checkState, fromMeasuredJob, toDraftSource } from './verify-draft-build';
import {
  parseVerifyCriteria,
  reconcileCriteria,
  type ReconcileResult,
} from './verify-draft-reconcile';
import { appendShadowRecord, buildShadowRecord, readPromotionStats } from './verify-draft-shadow';
import type { MeasuredVerification } from '../verify-claim';

/** Minimal shape of the validator result the gate reads. */
export interface GateValidation {
  ok: boolean;
  severity: number;
  summary: string;
}

// Same predicate as the gate's bounce condition (status-transition-verify-gate.ts).
const REJECTS = (v: GateValidation) => !v.ok && v.severity >= 80;

function reconcileFor(content: string, measured?: MeasuredVerification): ReconcileResult {
  const parsed = parseVerifyCriteria(content);
  const job = measured?.job;
  // Without a measured job there is nothing to contradict; keep the parse codes only.
  if (!job)
    return reconcileCriteria(parsed.kind === 'ok' ? { kind: 'none' } : parsed, toDraftSource({}));
  return reconcileCriteria(parsed, fromMeasuredJob(job));
}

/** Outcome of the new method. / 新方式の判定 */
export interface NewMethodResult {
  verdict: 'pass' | 'fail';
  codes: string[];
  messages: string[];
}

/**
 * Judge a saved verify.md by the new method alone. It never sees the old
 * validator's verdict, so the two can genuinely disagree.
 *
 * @param content - verify.md body. / verify.md 本文
 * @param measured - Measured evidence. / 実測
 * @returns fail when a check failed or is undecidable, or a criterion contradicts the machine. / 判定
 */
export function evaluateNewMethod(
  content: string,
  measured?: MeasuredVerification,
): NewMethodResult {
  const source = measured?.job ? fromMeasuredJob(measured.job) : toDraftSource({});
  // Run the draft for real so a broken draft surfaces here, not only in the prompt.
  buildVerifyDraft(source);
  const r = reconcileFor(content, measured);
  const codes = [...r.codes];
  const messages = r.rejectReasons.map((x) => `[${x.code}] ${x.message}`);
  const named = (state: string) =>
    source.checks.filter((c) => checkState(c) === state).map((c) => c.name);
  const failed = named('failed');
  const unknown = named('indeterminate');
  if (failed.length > 0) {
    codes.push('gate-check-failed');
    messages.push(`[gate-check-failed] 機械の結果では ${failed.join(', ')} が失敗している`);
  }
  if (unknown.length > 0) {
    codes.push('gate-check-indeterminate');
    messages.push(`[gate-check-indeterminate] 機械の結果では ${unknown.join(', ')} の合否が不明`);
  }
  const reject = r.rejectReasons.length > 0 || failed.length > 0 || unknown.length > 0;
  return { verdict: reject ? 'fail' : 'pass', codes: [...new Set(codes)], messages };
}

/**
 * Shadow run: record the old verdict (from the caller's validator result) and
 * the independently computed new verdict. Swallows every error.
 *
 * @param p - Task, report, measured evidence and the old validator result. / 入力
 * @returns true when a line was written. / 記録したか
 */
export async function observeDraftShadow(p: {
  taskId: number;
  content: string;
  measured?: MeasuredVerification;
  validation: GateValidation;
  dir?: string;
}): Promise<boolean> {
  try {
    if (!isVerifyDraftShadowEnabled()) return false;
    // NOTE: Tests that pass no dir must not write into the operator's real log directory.
    if (!p.dir && process.env.NODE_ENV === 'test') return false;
    const withoutDraft = REJECTS(p.validation) ? 'fail' : 'pass';
    const next = evaluateNewMethod(p.content, p.measured);
    return await appendShadowRecord(
      buildShadowRecord({
        taskId: p.taskId,
        withDraft: next.verdict,
        withoutDraft,
        reasonCodes: next.codes,
      }),
      p.dir,
    );
  } catch {
    return false;
  }
}

/** Injection points for the promotion check. / 昇格判定の差し替え口 */
export interface PromotionDeps {
  enabled?: boolean;
  shadowEnabled?: boolean;
  /** Whether this save's shadow record was written; unknown counts as false. / 今回の記録を書けたか */
  recorded?: boolean;
  /** Shadow log directory override (tests). / 記録先の差し替え */
  dir?: string;
  promoted?: () => Promise<boolean>;
}

/**
 * Fold the new method's rejections into the validation. Applies only when the
 * draft flag, the shadow run, this save's record and the promotion criteria are all true; any doubt
 * returns the input unchanged (stricter-only, closed on failure).
 *
 * @param validation - Result of the existing validator. / 既存の検証結果
 * @param content - verify.md body. / verify.md 本文
 * @param measured - Measured evidence. / 実測
 * @param deps - Overrides for tests. / テスト用の差し替え
 * @returns The same object when nothing changes. / 変更が無ければ同じ値
 */
export async function applyDraftRejections<T extends GateValidation>(
  validation: T,
  content: string,
  measured: MeasuredVerification | undefined,
  deps: PromotionDeps = {},
): Promise<T> {
  try {
    if (!(deps.enabled ?? isVerifyDraftEnabled())) return validation;
    if (!(deps.shadowEnabled ?? isVerifyDraftShadowEnabled())) return validation;
    // NOTE: 今回の記録が一致率の根拠に入っていない状態では、新方式を本番に効かせない。
    if (deps.recorded !== true) return validation;
    const promoted =
      deps.promoted ?? (async () => (await readPromotionStats(new Date(), deps.dir)).ready);
    if (!(await promoted())) return validation;
    const next = evaluateNewMethod(content, measured);
    if (next.verdict === 'pass') return validation;
    const extra = next.messages.join(' / ');
    return {
      ...validation,
      ok: false,
      severity: Math.max(validation.severity, 80),
      summary: validation.summary ? `${validation.summary} / ${extra}` : extra,
    };
  } catch {
    return validation;
  }
}
