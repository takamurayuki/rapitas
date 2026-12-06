/**
 * sleep-config
 *
 * Shared limits, eligibility lists and the narrow DB shape of the nightly
 * knowledge sleep (services/memory/sleep/), plus the merge-candidate query and
 * outcome-row format shared with the daily report. Not responsible for running
 * any stage.
 */
import type { OutcomeClass } from './outcome-collect';
import type { SleepDb } from './sleep-db';
import { notLearnedPreference } from '../../assistant/preferences/preference-guard';

/**
 * Source types the sleep may re-weigh, merge or mark. Hypotheses, concerns,
 * ideas, playbooks, supervisor lessons and miss signatures use `confidence`
 * and `forgettingStage` with their own meaning, so they are never touched.
 */
export const SLEEP_SOURCE_TYPES: readonly string[] = [
  'agent_execution',
  'user_learning',
  'task_pattern',
  'distilled_procedure',
  'consolidated',
  'failure_lesson',
];

/** `validationMethod` prefix of an entry folded into a merged entry. */
export const MERGED_INTO_PREFIX = 'merged_into:';

/** `sourceId` prefix of an entry created by the nightly merge. */
export const SLEEP_MERGE_SOURCE_PREFIX = 'sleep_merge:';

/** Highest decayScore a dormant-capped entry may keep (active starts at 0.5). */
export const DORMANT_DECAY_CAP = 0.49;

/**
 * Read a positive integer env var. Only plain digit strings count: parseInt
 * would accept `5e2` or `10abc` as a valid limit.
 *
 * @param name - Env var name. / 環境変数名
 * @param fallback - Default value. / 既定値
 * @returns Parsed value or the default. / 値または既定値
 */
export function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const v = Number(raw);
  return Number.isSafeInteger(v) && v > 0 ? v : fallback;
}

/**
 * Read a similarity threshold in (0, 1] from env.
 *
 * @param name - Env var name. / 環境変数名
 * @param fallback - Default value. / 既定値
 * @returns Parsed value or the default. / 値または既定値
 */
export function envUnitFloat(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^(?:0?\.\d+|1(?:\.0+)?)$/.test(raw)) return fallback;
  const v = Number(raw);
  return v > 0 && v <= 1 ? v : fallback;
}

/** Limits of one night, read when the run starts. */
export interface SleepLimits {
  reconMaxMs: number;
  reconMaxUnits: number;
  reconWindowDays: number;
  staleMaxMs: number;
  staleMaxEntries: number;
  mergeMaxMs: number;
  mergeMaxClusters: number;
  mergeMinSim: number;
}

/**
 * Resolve the night's limits from env (see .env.example).
 *
 * @returns Limits with defaults applied. / 既定値を補った上限
 */
export function readSleepLimits(): SleepLimits {
  return {
    reconMaxMs: envPositiveInt('RAPITAS_KB_SLEEP_RECON_MAX_MS', 30_000),
    reconMaxUnits: envPositiveInt('RAPITAS_KB_SLEEP_RECON_MAX_UNITS', 500),
    reconWindowDays: envPositiveInt('RAPITAS_KB_SLEEP_RECON_WINDOW_DAYS', 14),
    staleMaxMs: envPositiveInt('RAPITAS_KB_SLEEP_STALE_MAX_MS', 30_000),
    staleMaxEntries: envPositiveInt('RAPITAS_KB_SLEEP_STALE_MAX_ENTRIES', 300),
    mergeMaxMs: envPositiveInt('RAPITAS_KB_SLEEP_MERGE_MAX_MS', 90_000),
    mergeMaxClusters: envPositiveInt('RAPITAS_KB_SLEEP_MERGE_MAX_CLUSTERS', 10),
    mergeMinSim: envUnitFloat('RAPITAS_KB_SLEEP_MERGE_MIN_SIM', 0.92),
  };
}

/** Let the event loop serve requests between batches of DB work. */
export function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** validationStatus values the nightly merge may fold. */
export const MERGEABLE_STATUSES: readonly string[] = ['pending', 'validated'];

/** An active entry the nightly merge may fold, as both readers need it. */
export interface MergeCandidate {
  id: number;
  workspaceId: number | null;
  themeId: number | null;
  title: string;
  content: string;
  category: string;
  confidence: number;
}

/**
 * Load the entries the nightly merge may fold: active, of a sleep source type,
 * pending or validated, not pinned, and not in an unresolved contradiction.
 * Shared by the merge and the daily report so both count the same clusters.
 *
 * @param db - DB with entries and contradictions. / DB
 * @param now - Reference time for the pin check. / 基準時刻
 * @returns Eligible entries in ascending id order. / 対象の知識
 */
export async function loadMergeCandidates(
  db: Pick<SleepDb, 'knowledgeEntry' | 'knowledgeContradiction'>,
  now: Date,
): Promise<MergeCandidate[]> {
  const candidates = await db.knowledgeEntry.findMany({
    where: {
      forgettingStage: 'active',
      sourceType: { in: [...SLEEP_SOURCE_TYPES] },
      validationStatus: { in: [...MERGEABLE_STATUSES] },
      OR: [{ pinnedUntil: null }, { pinnedUntil: { lte: now } }],
      AND: [notLearnedPreference()],
    },
    select: {
      id: true,
      workspaceId: true,
      themeId: true,
      title: true,
      content: true,
      category: true,
      confidence: true,
    },
    orderBy: { id: 'asc' },
  });
  // NOTE: an entry in an unresolved contradiction is rewritten by the 5 AM
  // drain, which could flip a merged original out of 'rejected'.
  const open = await db.knowledgeContradiction.findMany({
    where: { resolution: null },
    select: { entryAId: true, entryBId: true },
  });
  const contested = new Set(open.flatMap((c) => [c.entryAId, c.entryBId]));
  return candidates.filter((c) => !contested.has(c.id));
}

/** Ledger `triggerSource` prefix of an outcome row. */
export const OUTCOME_TRIGGER_PREFIX = 'sleep:outcome:';

const TRIGGER_RE = /^sleep:outcome:k(\d+):t(\d+):(completed|bounced|recurred)$/;

/**
 * Parse an outcome row's trigger source.
 *
 * @param trigger - KnowledgeReconsolidation.triggerSource. / 記録の発生元
 * @returns Entry, task and outcome class, or null for other rows. / 解析結果
 */
export function parseOutcomeTrigger(
  trigger: string | null,
): { entryId: number; taskId: number; cls: OutcomeClass } | null {
  const m = trigger ? TRIGGER_RE.exec(trigger) : null;
  return m ? { entryId: Number(m[1]), taskId: Number(m[2]), cls: m[3] as OutcomeClass } : null;
}

const UNCHANGED_RE = /のまま（(上限|下限)のため変化なし）$/;

/**
 * Wording of a confidence change on an outcome row. The daily report tells
 * unchanged rows apart by this text, so the writer must use this function.
 *
 * @param before - Confidence before. / 変更前の確かさ
 * @param next - Confidence after clamping. / 変更後の確かさ
 * @param delta - Requested change. / 求めた変化量
 * @returns Change text. / 変化の文言
 */
export function confidenceChangeText(before: number, next: number, delta: number): string {
  return next === before
    ? `確かさ ${before} のまま（${delta > 0 ? '上限' : '下限'}のため変化なし）`
    : `確かさ ${before} → ${next}`;
}

/**
 * Whether an outcome row's text records a clamped, unchanged confidence.
 *
 * @param text - KnowledgeReconsolidation.predictionError. / 記録の文言
 * @returns True when the confidence did not change. / 変化がなければ true
 */
export function isUnchangedOutcomeText(text: string | null): boolean {
  return text ? UNCHANGED_RE.test(text) : false;
}
