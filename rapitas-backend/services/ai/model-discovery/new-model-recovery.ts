/**
 * model-discovery/new-model-recovery
 *
 * Finishes switches from the intent/done history: only pairs with an `intent`
 * and no `done` are touched; a pair with `done` is never read again, so a
 * person who changed a role back is not overridden. Not responsible for
 * finding candidates or writing the overrides file (new-model-discovery.ts).
 */
import { createLogger } from '../../../config/logger';
import { readModelOverrideHistory } from '../model-tier-table/model-overrides-history';
import { getEffectiveTable } from '../model-tier-table/tier-table';
import type { ModelTierEntry } from '../model-tier-table/tier-table-types';
import type { DiscoveryDeps } from './new-model-discovery';

const log = createLogger('new-model-recovery');
const NOTICE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Append one history line unless the same (from, to, role, state) is already there.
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
  const has = readModelOverrideHistory().some(
    (e) => e.fromModelId === from && e.toModelId === to && e.role === role && e.state === state,
  );
  if (!has) {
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
      tableIntent: false,
      roles: new Map(),
    };
    pairs.set(key, pair);
    if (h.role === 'table') {
      if (h.state === 'done') pair.tableDoneAt = h.at;
      else pair.tableIntent = true;
      continue;
    }
    const role = pair.roles.get(h.role) ?? { intent: false, done: false };
    role[h.state] = true;
    pair.roles.set(h.role, role);
  }
  return [...pairs.values()];
}

type WriteRows = (from: ModelTierEntry, to: string) => boolean;

/**
 * Run the whole switch for one pair, from the first step, skipping what is done:
 * (1) add the new row if the table lacks it, (2) list the roles that use the old
 * id now, (3) per role: intent, rewrite, done only when a row changed, (4) table
 * done and the notice. The same function serves today's switch and the next
 * day's recovery, so a crash at any step ends on the same path.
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
  let clean = true;
  const listed = new Set(await deps.rolesUsing(pair.from));
  for (const role of listed) recordHistory(deps, pair.from, pair.to, role, 'intent');
  for (const role of listed) {
    try {
      // Conditional on the old id: 0 rows means someone changed it meanwhile, so no done.
      if ((await deps.rewriteRole(role, pair.from, pair.to)) > 0) {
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
      if ((await deps.currentRoleModel(role)) === pair.to) {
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
  }
  return 'ok';
}

/**
 * Redo every switch that has a table intent and no table done, then make sure a
 * recent switch has its notice. Pairs with a table done are never re-applied.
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
      if (!pair.tableDoneAt && pair.tableIntent) {
        if ((await applySwitch(deps, writeRows, pair)) === 'corrupt') {
          status = 'corrupt';
          continue;
        }
      }
      if (!pair.tableDoneAt) continue;
      const known = getEffectiveTable().rows.some((r) => r.modelId === pair.to);
      const age = deps.now().getTime() - new Date(pair.tableDoneAt).getTime();
      const link = `model-switch:${pair.from}:${pair.to}`;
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
