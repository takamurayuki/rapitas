/**
 * adoption-metrics
 *
 * Counts, for a period, how many of ラピ's drafts were adopted as is, adopted
 * after editing or declined, and what kinds of rewording the user made.
 * Not responsible for writing outcomes (see routes/ai/assistant-proposal-outcome.ts)
 * or for showing the numbers; nothing calls this yet.
 */
import { prisma } from '../../../config/database';
import type { ProposalOutcomeKind } from './proposal-outcome';

/** A draft row (`task.draft` / `roadmap.draft`); its `createdAt` decides the period. */
export interface DraftRow {
  id: number;
  createdAt: Date;
}

/** A `proposal.outcome` row; `proposalId` is the draft row's id. */
export interface OutcomeRecord {
  id: number;
  proposalId: number;
  resultJson: string | null;
}

/** Half-open period `[from, to)`. */
export interface AdoptionPeriod {
  from: Date;
  to: Date;
}

/** Counts for one period. */
export interface AdoptionMetrics {
  adoptedAsIs: number;
  adoptedEdited: number;
  declined: number;
  /** Drafts in the period with no outcome yet; kept out of the denominator. */
  pending: number;
  /** Outcome rows whose draft row is missing, so no period can be decided. */
  orphan: number;
  /** Outcome rows that are unreadable or carry an unknown outcome. */
  skipped: number;
  /** adoptedAsIs / (adoptedAsIs + adoptedEdited + declined); null when that is 0. */
  adoptionRate: number | null;
  /** Rewording count per kind, from edited and declined outcomes. */
  rewordings: Record<string, number>;
}

const OUTCOMES: readonly string[] = [
  'adopted_as_is',
  'adopted_edited',
  'declined',
] satisfies ProposalOutcomeKind[];
const KINDS = new Set([
  'title',
  'description',
  'criteria',
  'stepCount',
  'step.title',
  'step.criteria',
]);

/** Fold `step3.title` to `step.title`; anything outside the known words is `other`. */
function rewordingKind(word: string): string {
  const folded = word.replace(/^step\d+\./, 'step.');
  return KINDS.has(folded) ? folded : 'other';
}

function readOutcome(
  json: string | null,
): { outcome: ProposalOutcomeKind; changed: string[] } | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== 'object') return null;
    const { outcome, changed } = value as { outcome?: unknown; changed?: unknown };
    if (typeof outcome !== 'string' || !OUTCOMES.includes(outcome)) return null;
    const words = Array.isArray(changed) ? changed.filter((c) => typeof c === 'string') : [];
    return { outcome: outcome as ProposalOutcomeKind, changed: words };
  } catch {
    return null;
  }
}

/**
 * Count adoption and rewordings for the drafts made inside a period.
 *
 * @param drafts - Draft rows, including ones outside the period / 下書き行
 * @param outcomes - Outcome rows, recorded at any time / 結末行
 * @param period - `[from, to)` on the draft's `createdAt` / 提案時刻で切る期間
 * @returns The counts; the rate is null with no decided proposal / 集計結果
 */
export function computeAdoptionMetrics(
  drafts: DraftRow[],
  outcomes: OutcomeRecord[],
  period: AdoptionPeriod,
): AdoptionMetrics {
  const result: AdoptionMetrics = {
    adoptedAsIs: 0,
    adoptedEdited: 0,
    declined: 0,
    pending: 0,
    orphan: 0,
    skipped: 0,
    adoptionRate: null,
    rewordings: {},
  };
  if (period.from.getTime() >= period.to.getTime()) return result;

  // The latest row per proposal wins; records are rewritten in place, so this is a guard.
  const latest = new Map<number, OutcomeRecord>();
  for (const row of outcomes) {
    const kept = latest.get(row.proposalId);
    if (!kept || row.id > kept.id) latest.set(row.proposalId, row);
  }
  const inPeriod = new Set<number>();
  const known = new Set<number>();
  for (const draft of drafts) {
    known.add(draft.id);
    const t = draft.createdAt.getTime();
    if (t >= period.from.getTime() && t < period.to.getTime()) inPeriod.add(draft.id);
  }

  for (const [proposalId, row] of latest) {
    if (!known.has(proposalId)) {
      result.orphan += 1;
      continue;
    }
    if (!inPeriod.has(proposalId)) continue;
    const read = readOutcome(row.resultJson);
    if (!read) {
      result.skipped += 1;
      inPeriod.delete(proposalId); // an unreadable outcome is not a pending draft either
      continue;
    }
    inPeriod.delete(proposalId);
    if (read.outcome === 'adopted_as_is') result.adoptedAsIs += 1;
    else if (read.outcome === 'adopted_edited') result.adoptedEdited += 1;
    else result.declined += 1;
    if (read.outcome === 'adopted_as_is') continue;
    // One edit counts each kind once, so a many-step roadmap edit is not weighted by its length.
    for (const kind of new Set(read.changed.map(rewordingKind))) {
      result.rewordings[kind] = (result.rewordings[kind] ?? 0) + 1;
    }
  }
  result.pending = inPeriod.size;
  const decided = result.adoptedAsIs + result.adoptedEdited + result.declined;
  result.adoptionRate = decided > 0 ? result.adoptedAsIs / decided : null;
  return result;
}

/**
 * Read the rows for a period and count them; read-only.
 *
 * @param period - `[from, to)` on the draft's time / 期間
 * @returns The counts / 集計結果
 */
export async function loadAdoptionMetrics(period: AdoptionPeriod): Promise<AdoptionMetrics> {
  let unreadable = 0;
  const drafts = await prisma.assistantAction.findMany({
    where: {
      capabilityId: { in: ['task.draft', 'roadmap.draft'] },
      createdAt: { gte: period.from, lt: period.to },
    },
    select: { id: true, createdAt: true },
  });
  // NOTE: no upper bound on the outcome side; an outcome often lands after the period ends.
  const outcomes = await prisma.assistantAction.findMany({
    where: { capabilityId: 'proposal.outcome', createdAt: { gte: period.from } },
    select: { id: true, argumentsJson: true, resultJson: true },
  });
  const records = outcomes.flatMap((row): OutcomeRecord[] => {
    let proposalId: unknown;
    try {
      proposalId = (JSON.parse(row.argumentsJson ?? '') as { proposalId?: unknown } | null)
        ?.proposalId;
    } catch {
      proposalId = undefined;
    }
    if (typeof proposalId === 'number') {
      return [{ id: row.id, proposalId, resultJson: row.resultJson }];
    }
    // Without a proposal id the row cannot be tied to a draft; report it as skipped.
    unreadable += 1;
    return [];
  });
  const have = new Set(drafts.map((d) => d.id));
  const missing = [...new Set(records.map((r) => r.proposalId))].filter((id) => !have.has(id));
  // Drafts outside the period are read so their outcomes are not mistaken for orphans.
  const others = missing.length
    ? await prisma.assistantAction.findMany({
        where: { id: { in: missing }, capabilityId: { in: ['task.draft', 'roadmap.draft'] } },
        select: { id: true, createdAt: true },
      })
    : [];
  const metrics = computeAdoptionMetrics([...drafts, ...others], records, period);
  return { ...metrics, skipped: metrics.skipped + unreadable };
}
