/**
 * delegation-policy
 *
 * Which question kinds ラピ may answer under delegation (task 1746): the kinds
 * a person listed in `RAPITAS_RAPI_DELEGATION_KINDS` before start-up, and the
 * per-kind state rows (append-only `AssistantAction` rows; the newest is in
 * force). No HTTP route can enable a kind. NOT responsible for judging a
 * question or for demotion; it only records the state they decide.
 */
import { createLogger } from '../../../config/logger';

const log = createLogger('supervision:delegation');

/** Env var a person sets before start-up; comma separated kinds. */
export const DELEGATION_KINDS_ENV = 'RAPITAS_RAPI_DELEGATION_KINDS';
/** `AssistantAction.capabilityId` of a per-kind state row. */
export const DELEGATION_STATE_CAPABILITY = 'supervision.delegation-state';
/** `AssistantAction.capabilityId` of the audit record of one delegated answer. */
export const DELEGATED_ANSWER_CAPABILITY = 'supervision.delegated-answer';

/** Kinds a delegation stage exists for. */
export const DELEGATION_KINDS = [
  'criteria_adoption',
  'design_choice',
  'purpose_free_text',
] as const;
export type DelegationKind = (typeof DELEGATION_KINDS)[number];
/** Kinds ラピ actually answers once active; free text stays a shadow (decision d2). */
export const APPLICABLE_KINDS: ReadonlySet<string> = new Set([
  'criteria_adoption',
  'design_choice',
]);

/** Shadow outcomes a kind was enabled on: bad ones among the newest settled. */
export interface Baseline {
  bad: number;
  total: number;
  /** Shadow row keys counted. */
  keys: string[];
}

/** Only `active` answers. */
export type DelegationStateValue =
  | 'awaiting_baseline'
  | 'active'
  | 'demoted'
  | 'cleared'
  | 'shadow_only';

/** One state row (`AssistantAction.resultJson`). */
export interface DelegationState {
  version: 1;
  category: DelegationKind;
  state: DelegationStateValue;
  /** One enable of the kind; demotion counts only answers of the current one. */
  activationId: string | null;
  /** Largest `WorkflowTransition.id` when the kind became active. */
  activationTransitionId: number | null;
  baseline: Baseline | null;
  reason: string | null;
  at: string;
}

/** A state row with its AssistantAction id. */
export interface StoredState {
  id: number;
  state: DelegationState;
}

/** The slice of the Prisma client the state rows use. */
export interface DelegationStateDb {
  assistantAction: {
    findMany(
      args: unknown,
    ): Promise<{ id: number; argumentsJson: string | null; resultJson: string | null }[]>;
    create(args: unknown): Promise<{ id: number }>;
  };
  workflowTransition: { findFirst(args: unknown): Promise<{ id: number } | null> };
}

/**
 * The kinds listed in the start-up setting. Unknown values are dropped with a warning.
 *
 * @param env - Environment. / 環境変数
 * @returns Known kinds in a fixed order; none when unset. / 指定された種類
 */
export function readEnabledKinds(
  env: Record<string, string | undefined> = process.env,
): DelegationKind[] {
  const listed = (env[DELEGATION_KINDS_ENV] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = listed.filter((k) => !(DELEGATION_KINDS as readonly string[]).includes(k));
  if (unknown.length > 0)
    log.warn({ unknown }, `[delegation] ${DELEGATION_KINDS_ENV}: unknown kinds ignored`);
  return DELEGATION_KINDS.filter((k) => listed.includes(k));
}

function parseState(resultJson: string | null): DelegationState | null {
  try {
    const s = JSON.parse(resultJson ?? '') as DelegationState;
    return s?.version === 1 && typeof s.state === 'string' && typeof s.category === 'string'
      ? s
      : null;
  } catch {
    return null;
  }
}

/**
 * The newest state row of every kind. A row that cannot be parsed hides the
 * older ones: its kind reads as having no state and is never answered.
 *
 * @param db - Prisma client slice. / クライアント
 * @returns Newest state per kind. / 種類ごとの最新の状態
 */
export async function readLatestStates(
  db: Pick<DelegationStateDb, 'assistantAction'>,
): Promise<Map<DelegationKind, StoredState | null>> {
  const rows = await db.assistantAction.findMany({
    where: { capabilityId: DELEGATION_STATE_CAPABILITY },
    select: { id: true, argumentsJson: true, resultJson: true },
    orderBy: { id: 'asc' },
  });
  const latest = new Map<DelegationKind, StoredState | null>();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const kind = DELEGATION_KINDS.find((k) =>
      row.argumentsJson?.startsWith(`delegation-state:${k}:`),
    );
    if (!kind) continue;
    const state = parseState(row.resultJson);
    latest.set(kind, state ? { id: row.id, state } : null);
  }
  return latest;
}

/**
 * Append a state row unless another writer already followed the same previous row.
 *
 * @param db - Prisma client slice. / クライアント
 * @param previousId - Id of the newest row read, 0 when none. / 直前に読んだ行のID
 * @param state - Row to append. / 追記する状態
 * @returns The stored row, or null when the key was taken. / 保存した行
 */
export async function appendState(
  db: DelegationStateDb,
  previousId: number,
  state: DelegationState,
): Promise<StoredState | null> {
  // The key names the row this one follows, so two writers of the same change collide.
  const key = `delegation-state:${state.category}:${previousId}`;
  const taken = await db.assistantAction.findMany({
    where: { capabilityId: DELEGATION_STATE_CAPABILITY, argumentsJson: key },
    select: { id: true, argumentsJson: true, resultJson: true },
  });
  if (taken.some((r) => r.argumentsJson === key)) return null;
  const created = await db.assistantAction.create({
    data: {
      capabilityId: DELEGATION_STATE_CAPABILITY,
      status: 'executed',
      argumentsJson: key,
      resultJson: JSON.stringify(state),
    },
  });
  log.info(
    {
      category: state.category,
      state: state.state,
      reason: state.reason,
      activationId: state.activationId,
    },
    '[delegation] state changed',
  );
  return { id: created.id, state };
}

async function maxTransitionId(db: DelegationStateDb): Promise<number> {
  const row = await db.workflowTransition.findFirst({
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  return row?.id ?? 0;
}

const base = (category: DelegationKind, now: Date) => ({
  version: 1 as const,
  category,
  activationId: null,
  activationTransitionId: null,
  baseline: null,
  reason: null,
  at: now.toISOString(),
});

/**
 * Bring the state rows in line with the start-up setting (decision d4): a kind
 * newly listed gets a new activation; a kind still listed keeps its state, so
 * a demotion survives a restart; a kind no longer listed is cleared. A kind
 * waiting for its baseline is re-measured every call.
 *
 * @param db - Prisma client slice. / クライアント
 * @param enabled - Kinds in the start-up setting. / 設定で指定された種類
 * @param now - Clock. / 現在時刻
 * @param computeBaseline - Shadow outcomes of a kind, null when fewer than 20 settled. / 基準の計算
 * @returns Newest state per kind after the call. / 照合後の状態
 */
export async function reconcileDelegationStates(
  db: DelegationStateDb,
  enabled: readonly DelegationKind[],
  now: Date,
  computeBaseline: (kind: DelegationKind) => Promise<Baseline | null>,
): Promise<Map<DelegationKind, StoredState | null>> {
  const latest = await readLatestStates(db);
  for (const kind of DELEGATION_KINDS) {
    const current = latest.get(kind) ?? null;
    const prevId = current?.id ?? 0;
    const value = current?.state.state ?? null;
    const write = async (state: DelegationState) => {
      const stored = await appendState(db, prevId, state);
      if (stored) latest.set(kind, stored);
    };
    if (!enabled.includes(kind)) {
      if (current && value !== 'cleared')
        await write({ ...base(kind, now), state: 'cleared', reason: 'not_listed' });
      continue;
    }
    if (!APPLICABLE_KINDS.has(kind)) {
      if (value !== 'shadow_only')
        await write({ ...base(kind, now), state: 'shadow_only', reason: 'not_applicable' });
      continue;
    }
    if (value === 'active' || value === 'demoted') continue;
    if (value === 'awaiting_baseline' && current) {
      const baseline = await computeBaseline(kind);
      if (!baseline) continue;
      await write({
        ...current.state,
        state: 'active',
        baseline,
        activationTransitionId: await maxTransitionId(db),
        reason: 'baseline_filled',
        at: now.toISOString(),
      });
      continue;
    }
    const baseline = await computeBaseline(kind);
    await write({
      ...base(kind, now),
      state: baseline ? 'active' : 'awaiting_baseline',
      activationId: `${kind}:${prevId}:${now.getTime()}`,
      activationTransitionId: baseline ? await maxTransitionId(db) : null,
      baseline,
      reason: 'listed',
    });
  }
  return latest;
}
