/**
 * self-check-handoff
 *
 * Pure decision of whether an implementer may hand off to the verifier (task
 * 1583). It blocks only on states the implementer can clear itself: machine
 * checks failed, no or stale self-verification, no or stale self-check record,
 * an uncovered scenario row, or a self-review finding neither re-run away nor
 * dismissed with a reason. A self-review that could not run, an environment
 * that could not be measured, or a fingerprint that could not be computed is a
 * note only — the self-review is advisory and must never stall every task.
 * No I/O here; see self-check-apply.ts.
 */
import { buildScenarioRows, type ScenarioRow } from '../../agents/verification/review-criteria';
import type { SelfReviewResult } from './self-review-runner';
import { describeUnfinishedJob } from '../verification-refusal';

/** Blocker kinds — each one the implementer can clear itself. */
export type HandoffBlockerKind =
  | 'no_self_verification'
  | 'stale_self_verification'
  | 'machine_checks_failed'
  | 'inputs_changed_during_check'
  | 'no_self_check_record'
  | 'stale_self_check_record'
  | 'missing_coverage'
  | 'unprocessed_findings'
  | 'missing_entry_point_test';

/** Note kinds — recorded and handed to the verifier, never blocking. */
export type HandoffNoteKind =
  | 'self_review_unavailable'
  | 'environment_unverifiable'
  | 'fingerprint_unavailable'
  | 'minor_findings'
  | 'entry_point_returned';

/** One reason the handoff is held. */
export interface HandoffBlocker {
  kind: HandoffBlockerKind;
  detail: string;
  /** Scenario ids or finding keys this blocker is about. */
  ids?: string[];
}

/** One non-blocking observation. */
export interface HandoffNote {
  kind: HandoffNoteKind;
  detail: string;
  ids?: string[];
}

/** The decision; `ready` is true exactly when `blockers` is empty. */
export interface HandoffDecision {
  ready: boolean;
  blockers: HandoffBlocker[];
  notes: HandoffNote[];
}

/** What the implementer recorded via POST /self-check. */
export interface SelfCheckRecord {
  runId: string;
  rows: { id: string; tests?: string[]; notApplicable?: string }[];
  dismissals: { key: string; reason: string }[];
}

/** The latest self-verification job, as far as the decision needs it. */
export interface HandoffJob {
  runId: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  ok?: boolean;
  unverifiable?: boolean;
  /** Why the run is unconfirmed (task 1583); absent on records written before it. */
  unverifiableReason?: 'inputs_changed' | 'fingerprint_unavailable';
  /** The gate's own verdict, recorded even when the run is unconfirmed. */
  machineChecksOk?: boolean;
  failedCheckNames?: string[];
  fingerprintAtFinish?: string | null;
  selfReview?: SelfReviewResult;
  /** Why a failed job failed, including a refused measurement. */
  error?: string;
  changedFileCount?: number;
}

/** Inputs of {@link decideHandoff}. */
export interface HandoffInput {
  job: HandoffJob | null;
  record: SelfCheckRecord | null;
  /** Fingerprint of the worktree now; null when it could not be computed. */
  currentFingerprint: string | null;
  /** Fallback for the scenario rows when the job carries no self-review. */
  acceptanceCriteria: string[];
}

/**
 * The scenario rows a self-check must cover: the job's own rows, else rows
 * built from the criteria — both come from review-criteria.
 *
 * @param input - Decision inputs / 判定の入力
 * @returns Scenario rows / 場面の行
 */
export function rowsToCover(
  input: Pick<HandoffInput, 'job' | 'acceptanceCriteria'>,
): ScenarioRow[] {
  return input.job?.selfReview?.scenarioRows ?? buildScenarioRows(input.acceptanceCriteria);
}

/**
 * Decide whether the implementer may hand off to the verifier.
 *
 * @param input - Latest job, latest record, current fingerprint, criteria / 判定の入力
 * @returns Blockers (empty = ready) and notes / 保留理由と注記
 */
export function decideHandoff(input: HandoffInput): HandoffDecision {
  const blockers: HandoffBlocker[] = [];
  const notes: HandoffNote[] = [];
  const done = () => ({ ready: blockers.length === 0, blockers, notes });
  const { job, record } = input;

  if (!job || job.status !== 'completed') {
    blockers.push({
      kind: 'no_self_verification',
      detail: job
        ? describeUnfinishedJob(job)
        : '自己検証の記録がない。run-verification を実行する',
    });
    return done();
  }

  if (input.currentFingerprint === null) {
    notes.push({ kind: 'fingerprint_unavailable', detail: '現在の指紋を計算できなかった' });
  } else if (job.fingerprintAtFinish !== input.currentFingerprint) {
    blockers.push({
      kind: 'stale_self_verification',
      detail: '自己検証の後にコードが変わった。run-verification をやり直す',
    });
  }

  // NOTE: Task 1583 (F2, review 1–2) — the machine-check failure is judged first and
  // independently of whether the run was confirmed, so a missing fingerprint can
  // never hide a failed check. Only a run whose checks all passed is a note.
  const failedNames = job.failedCheckNames ?? [];
  const machineFailed =
    (job.unverifiable !== true && job.ok === false) ||
    job.machineChecksOk === false ||
    failedNames.length > 0;
  const verdictMissing =
    job.unverifiable === true &&
    job.unverifiableReason === 'fingerprint_unavailable' &&
    job.machineChecksOk === undefined;
  if (machineFailed) {
    blockers.push({
      kind: 'machine_checks_failed',
      detail: failedNames.length
        ? `機械の検査（${failedNames.join('、')}）が落ちている。直して run-verification をやり直す`
        : '機械の検査（lint・型・テスト等）が落ちている。直して run-verification をやり直す',
    });
  } else if (verdictMissing) {
    blockers.push({
      kind: 'machine_checks_failed',
      detail: '検査の合否が記録されていない。run-verification をやり直す',
    });
  }
  if (job.unverifiable === true && job.unverifiableReason !== 'fingerprint_unavailable') {
    blockers.push({
      kind: 'inputs_changed_during_check',
      detail:
        '検査中にコードか計画が変わり、自己検証が確定しなかった。書き換えを止めて run-verification をやり直す',
    });
  } else if (
    job.unverifiable === true &&
    !machineFailed &&
    !verdictMissing &&
    job.fingerprintAtFinish === input.currentFingerprint
  ) {
    notes.push({
      kind: 'environment_unverifiable',
      detail: '指紋を計算できず自己検証が確定しなかった（検査は通過）。検証の担当が測り直す',
    });
  }

  const review = job.selfReview;
  // NOTE: Task 1587 — the carried findings could not be read. As a note they would
  // vanish and the task would pass, so it is held until a re-run reads them.
  if (review?.status === 'carry_unavailable') {
    blockers.push({
      kind: 'unprocessed_findings',
      detail: '持ち越した指摘を読み出せない。run-verification をやり直す',
    });
  } else if (review && review.status !== 'ok') {
    notes.push({ kind: 'self_review_unavailable', detail: `自己レビューは ${review.status}` });
  } else if (!review) {
    notes.push({ kind: 'self_review_unavailable', detail: '自己レビューの結果がない' });
  }

  if (!record) {
    blockers.push({
      kind: 'no_self_check_record',
      detail: 'POST /self-check で場面の表の対応と指摘の却下を記録する',
    });
    return done();
  }
  if (record.runId !== job.runId) {
    blockers.push({
      kind: 'stale_self_check_record',
      detail: `記録の runId ${record.runId} が最新の自己検証 ${job.runId} と違う。最新の runId で記録し直す`,
    });
    return done();
  }

  const covered = new Set(
    record.rows
      .filter((r) => (r.tests?.length ?? 0) > 0 || (r.notApplicable?.trim().length ?? 0) > 0)
      .map((r) => r.id),
  );
  const missing = rowsToCover(input)
    .map((r) => r.id)
    .filter((id) => !covered.has(id));
  if (missing.length > 0) {
    blockers.push({
      kind: 'missing_coverage',
      detail: `テストも対象外の理由もない場面が ${missing.length} 件ある`,
      ids: missing,
    });
  }

  if (review?.status === 'ok') {
    const dismissed = new Set(record.dismissals.map((d) => d.key));
    // NOTE: minor means 修正を要求しない in the shared SEVERITY_DEFINITION, so it is a note.
    const open = review.findings.filter((f) => !dismissed.has(f.key));
    const blocking = open.filter((f) => f.severity !== 'minor').map((f) => f.key);
    const minor = open.filter((f) => f.severity === 'minor').map((f) => f.key);
    if (blocking.length > 0) {
      blockers.push({
        kind: 'unprocessed_findings',
        detail: `直しても却下もしていない自己レビューの指摘が ${blocking.length} 件ある。直したら run-verification をやり直し、外れなら理由を書いて却下する`,
        ids: [...new Set(blocking)],
      });
    }
    if (minor.length > 0) {
      notes.push({ kind: 'minor_findings', detail: `minor の指摘 ${minor.length} 件`, ids: minor });
    }
  }
  return done();
}

/** Transition causes this feature writes. */
export const SELF_CHECK_CAUSES = {
  hold: 'self_check_hold',
  question: 'self_check_question',
} as const;

/** The most holds in a row before the task goes to a question. */
export const MAX_CONSECUTIVE_HOLDS = 2;

/**
 * Count holds in a row: newest first, `self_check_hold` counts, an
 * implementer phase completion is skipped, anything else ends the run
 * (an answered question, a verify bounce, a plan approval).
 *
 * @param causesNewestFirst - Transition causes, newest first / 新しい順の遷移の原因
 * @returns Number of consecutive holds / 連続保留の回数
 */
export function countConsecutiveHolds(causesNewestFirst: readonly string[]): number {
  let holds = 0;
  for (const cause of causesNewestFirst) {
    if (cause === SELF_CHECK_CAUSES.hold) holds++;
    else if (cause === 'phase_completed:implementer') continue;
    else break;
  }
  return holds;
}

/**
 * Count questions this feature already asked in the same implementation
 * cycle (holds, implementer completions and answers do not end the cycle).
 *
 * @param causesNewestFirst - Transition causes, newest first / 新しい順の遷移の原因
 * @returns Number of earlier self-check questions / 同じサイクルの過去の質問数
 */
export function countPriorQuestions(causesNewestFirst: readonly string[]): number {
  const passThrough = new Set<string>([
    SELF_CHECK_CAUSES.hold,
    'phase_completed:implementer',
    'question_resolved',
    'question_auto_adopted',
  ]);
  let questions = 0;
  for (const cause of causesNewestFirst) {
    if (cause === SELF_CHECK_CAUSES.question) questions++;
    else if (!passThrough.has(cause)) break;
  }
  return questions;
}
