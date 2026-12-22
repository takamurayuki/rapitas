/**
 * model-discovery/new-model-recovery
 *
 * Finishes switches from the intent/done history. A table `done` closes a
 * generation of its (from, to) pair; only the open generation (lines after the
 * last table done) is read, so a person who changed a role back is not
 * overridden, while a later re-switch (overrides file deleted, new id still in
 * use) opens a new generation that is recorded, recovered and notified. Not responsible for
 * finding candidates or writing the overrides file (new-model-discovery.ts).
 */
import { createLogger } from '../../../config/logger';
import { readModelOverrideHistory } from '../model-tier-table/model-overrides-history';
import { parseModelId } from '../model-tier-table/model-family';
import { getEffectiveTable, latestModelInFamily } from '../model-tier-table/tier-table';
import type { ModelTierEntry } from '../model-tier-table/tier-table-types';
import type { DiscoveryDeps } from './new-model-discovery';

const log = createLogger('new-model-recovery');
const NOTICE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Append one history line unless the same (from, to, role, state) is already in
 * the current generation. A table intent opens a new generation after a table
 * done; other lines are dropped while the generation is closed.
 *
 * @param deps - Dependencies / 依存
 * @param from - Old modelId / 旧
 * @param to - New modelId / 新
 * @param role - Role name or `table` / 役名または table
 * @param state - Line state / 状態
 */
export function recordHistory(
  deps: DiscoveryDeps,
  from: string,
  to: string,
  role: string,
  state: 'intent' | 'done',
): void {
  const rows = readModelOverrideHistory().filter(
    (e) => e.state && e.fromModelId === from && e.toModelId === to,
  );
  // Position, not time, splits generations: lines can share a timestamp.
  let lastDone = -1;
  rows.forEach((e, i) => {
    if (e.role === 'table' && e.state === 'done') lastDone = i;
  });
  const current = rows.slice(lastDone + 1);
  const opens = role === 'table' && state === 'intent';
  if (lastDone >= 0 && !opens && !current.some((e) => e.role === 'table' && e.state === 'intent')) {
    return; // closed generation: a late line must not open a new one
  }
  if (!current.some((e) => e.role === role && e.state === state)) {
    deps.appendHistory({
      fromModelId: from,
      toModelId: to,
      role,
      state,
      at: deps.now().toISOString(),
    });
  }
}

export interface PairState {
  from: string;
  to: string;
  tableDoneAt: string | null;
  /** Completed generations (table done lines); numbers the notice link. */
  completed: number;
  tableIntent: boolean;
  roles: Map<string, { intent: boolean; done: boolean }>;
}

function collectPairs(): PairState[] {
  const pairs = new Map<string, PairState>();
  for (const h of readModelOverrideHistory()) {
    if (!h.state) continue; // rows from before states existed count as neither
    const key = `${h.fromModelId}\u0000${h.toModelId}`;
    const pair = pairs.get(key) ?? {
      from: h.fromModelId,
      to: h.toModelId,
      tableDoneAt: null,
      completed: 0,
      tableIntent: false,
      roles: new Map(),
    };
    pairs.set(key, pair);
    if (h.role === 'table') {
      if (h.state === 'done') {
        // A done closes the generation: later lines belong to the next one.
        pair.tableDoneAt = h.at;
        pair.completed += 1;
        pair.tableIntent = false;
        pair.roles = new Map();
      } else pair.tableIntent = true;
      continue;
    }
    const role = pair.roles.get(h.role) ?? { intent: false, done: false };
    role[h.state] = true;
    pair.roles.set(h.role, role);
  }
  return [...pairs.values()];
}

type WriteRows = (from: ModelTierEntry, to: string) => boolean;

/** Newest current id of the target's family; the recorded id when none can be named. */
function rewriteTarget(to: string): string {
  const parsed = parseModelId(to);
  if (!parsed) return to;
  return latestModelInFamily(parsed.vendor, parsed.family)?.modelId ?? to;
}

/**
 * Run the whole switch for one pair, from the first step, skipping what is done:
 * (1) add the new row if the table lacks it, (2) list the roles that use the old
 * id now, (3) per role: intent, rewrite, done only when a row changed, (4) table
 * done and the notice. Step (3) rewrites to the newest current id of the target's
 * family, not the recorded one, because a recovery can run after a later switch
 * already completed and would otherwise strand the role on a retired version.
 * The same function serves today's switch and the next day's recovery, so a
 * crash at any step ends on the same path.
 *
 * @param deps - Dependencies / 依存
 * @param writeRows - Writes the retired and new rows; false when the file is broken / 行の書き込み
 * @param pair - Pair to switch / 切り替える組
 * @returns `corrupt` when the overrides file is broken, else `ok` / 壊れていれば corrupt
 */
export async function applySwitch(
  deps: DiscoveryDeps,
  writeRows: WriteRows,
  pair: PairState,
): Promise<'ok' | 'corrupt'> {
  const rows = getEffectiveTable().rows;
  if (!rows.some((r) => r.modelId === pair.to)) {
    const fromRow = rows.find((r) => r.modelId === pair.from && r.status !== 'deprecated');
    if (!fromRow) {
      log.warn({ from: pair.from, to: pair.to }, '[new-model-recovery] old row is gone; skipped');
      return 'ok';
    }
    if (!writeRows(fromRow, pair.to)) return 'corrupt';
  }
  // After the row write: today's new row is only in the table from here on.
  const target = rewriteTarget(pair.to);
  let clean = true;
  const listed = new Set(await deps.rolesUsing(pair.from));
  for (const role of listed) recordHistory(deps, pair.from, pair.to, role, 'intent');
  for (const role of listed) {
    try {
      // Conditional on the old id: 0 rows means someone changed it meanwhile, so no done.
      if ((await deps.rewriteRole(role, pair.from, target)) > 0) {
        recordHistory(deps, pair.from, pair.to, role, 'done');
      }
    } catch (err) {
      clean = false; // no table done: the next run repeats the whole switch
      log.error({ err, role }, '[new-model-recovery] role rewrite failed');
    }
  }
  // Roles already moved to the new id whose done line was lost; other values are a person's choice.
  for (const [role, st] of pair.roles) {
    if (listed.has(role) || st.done || !st.intent) continue;
    try {
      // The recorded id too: the newest version may have moved on since the rewrite.
      const current = await deps.currentRoleModel(role);
      if (current === target || current === pair.to) {
        recordHistory(deps, pair.from, pair.to, role, 'done');
      }
    } catch (err) {
      clean = false;
      log.error({ err, role }, '[new-model-recovery] role check failed');
    }
  }
  if (clean) {
    recordHistory(deps, pair.from, pair.to, 'table', 'done');
    pair.tableDoneAt = deps.now().toISOString();
    pair.completed += 1;
    pair.tableIntent = false;
  }
  return 'ok';
}

/**
 * Redo every switch whose open generation has a table intent, then make sure a
 * recent switch has its notice. A closed generation is never re-applied.
 *
 * @param deps - Dependencies / 依存
 * @param writeRows - Writes the retired and new rows; false when the file is broken / 行の書き込み
 * @returns `corrupt` when a write found the overrides file broken / 壊れていれば corrupt
 */
export async function completePending(
  deps: DiscoveryDeps,
  writeRows: WriteRows,
): Promise<'ok' | 'corrupt'> {
  let status: 'ok' | 'corrupt' = 'ok';
  for (const pair of collectPairs()) {
    try {
      if (pair.tableIntent) {
        if ((await applySwitch(deps, writeRows, pair)) === 'corrupt') {
          status = 'corrupt';
          continue;
        }
      }
      if (!pair.tableDoneAt) continue;
      const known = getEffectiveTable().rows.some((r) => r.modelId === pair.to);
      const age = deps.now().getTime() - new Date(pair.tableDoneAt).getTime();
      // The first generation keeps the original link so its dedup holds.
      const link = `model-switch:${pair.from}:${pair.to}${pair.completed > 1 ? `:gen${pair.completed}` : ''}`;
      if (known && age <= NOTICE_WINDOW_MS && !(await deps.hasNotice(link))) {
        await deps.notify({
          title: `モデルを切り替えました: ${pair.from} → ${pair.to}`,
          message:
            '同じ系統の新しい版へ自動で切り替えました。料金は未確認です（前の版から写しました）。',
          link,
          metadata: { fromModelId: pair.from, toModelId: pair.to },
        });
      }
    } catch (err) {
      log.error({ err, from: pair.from, to: pair.to }, '[new-model-recovery] completion failed');
    }
  }
  return status;
}
