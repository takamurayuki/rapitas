/**
 * Plan Growth Kept
 *
 * Records, as a same-status workflow transition, a growth the gate let through
 * on the plan instead of carving it out (task 1899), and reads those records
 * back so the replan limit can count them.
 * It is NOT responsible for deciding whether a growth may pass (plan-growth-gate).
 */
import { prisma } from '../../../config';

/** Cause of a kept growth; plan_created → plan_created, like plan_growth_hold. */
export const PLAN_GROWTH_KEPT_CAUSE = 'plan_growth_kept';

/** One kept growth as stored in the transition metadata. */
export interface KeptGrowth {
  sha256: string;
  addedFiles: string[];
  baselineFiles: string[];
  keptIndex: number;
}

function parseKept(raw: string | null): KeptGrowth | null {
  try {
    const v = JSON.parse(raw ?? '{}') as Partial<KeptGrowth>;
    if (typeof v.sha256 !== 'string') return null;
    return {
      sha256: v.sha256,
      addedFiles: Array.isArray(v.addedFiles) ? v.addedFiles : [],
      baselineFiles: Array.isArray(v.baselineFiles) ? v.baselineFiles : [],
      keptIndex: typeof v.keptIndex === 'number' ? v.keptIndex : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Read the kept growths of a task, one per plan sha256.
 *
 * @param taskId - Task / 対象タスク
 * @returns Kept growths in record order / 通した増分
 * @throws When the database cannot be read — the caller holds the approval / 読み取り失敗
 */
export async function readKeptGrowths(taskId: number): Promise<KeptGrowth[]> {
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId, cause: PLAN_GROWTH_KEPT_CAUSE },
    orderBy: { id: 'asc' },
    select: { metadata: true },
  });
  const seen = new Set<string>();
  const out: KeptGrowth[] = [];
  for (const r of rows) {
    const k = parseKept(r.metadata);
    if (!k || seen.has(k.sha256)) continue; // a duplicate sha must not count twice
    seen.add(k.sha256);
    out.push(k);
  }
  return out;
}

/**
 * Record a growth kept on the plan. A sha256 already recorded is not written again.
 *
 * @param taskId - Task / 対象タスク
 * @param entry - sha256, the added and baseline files / 計画の sha と増えたファイル
 * @returns true when a row was written, false when the sha256 was already kept / 書いたか
 * @throws When the database cannot be read or written / 読み書きの失敗
 */
export async function recordGrowthKept(
  taskId: number,
  entry: { sha256: string; addedFiles: string[]; baselineFiles: string[] },
): Promise<boolean> {
  const kept = await readKeptGrowths(taskId);
  if (kept.some((k) => k.sha256 === entry.sha256)) return false;
  await prisma.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_created',
      toStatus: 'plan_created',
      actor: 'system',
      cause: PLAN_GROWTH_KEPT_CAUSE,
      phase: 'plan',
      metadata: JSON.stringify({ ...entry, keptIndex: kept.length + 1 }),
    },
  });
  return true;
}
