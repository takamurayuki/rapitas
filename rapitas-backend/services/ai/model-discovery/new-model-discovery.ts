/**
 * model-discovery/new-model-discovery
 *
 * Daily run that finds model ids newer than the effective tier table (from the
 * last 24h of executions and the provider probes), switches same-family newer
 * versions via model-overrides.json, replaces the old id in role configs and
 * notifies. Not responsible for classifying ids (new-model-planner.ts).
 *
 * Every switch is one idempotent applySwitch (new-model-recovery.ts), called for
 * today's candidates and for yesterday's unfinished intents alike.
 */
import { createLogger } from '../../../config/logger';
import type { appendModelOverrideHistory } from '../model-tier-table/model-overrides-history';
import {
  inspectModelOverrides,
  writeModelOverrides,
} from '../model-tier-table/model-overrides-store';
import { getEffectiveTable } from '../model-tier-table/tier-table';
import type { ModelTierEntry } from '../model-tier-table/tier-table-types';
import { completePending, recordHistory } from './new-model-recovery';
import { planModelSwitches, type SwitchPlan } from './new-model-planner';

const log = createLogger('new-model-discovery');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 30_000;

/** A notification the run wants created. */
export interface DiscoveryNotice {
  title: string;
  message: string;
  /** Dedup key: one notice per link. */
  link: string;
  metadata: Record<string, unknown>;
}

/** Everything the run touches outside the overrides files; injected for tests. */
export interface DiscoveryDeps {
  /** Distinct `AgentExecution.modelName` values created since `since`. */
  loadExecutionModelIds(since: Date): Promise<string[]>;
  /** Model ids the provider probes report. */
  probeModelIds(): Promise<string[]>;
  /** Roles whose modelId is currently `modelId`. */
  rolesUsing(modelId: string): Promise<string[]>;
  /** The role's current modelId (null when it has none). */
  currentRoleModel(role: string): Promise<string | null>;
  /** Set the role to `to` only while it is still `from`; returns the rows really updated. */
  rewriteRole(role: string, from: string, to: string): Promise<number>;
  /** Append one history line (injectable so tests can fail the write). */
  appendHistory(entry: Parameters<typeof appendModelOverrideHistory>[0]): void;
  hasNotice(link: string): Promise<boolean>;
  notify(notice: DiscoveryNotice): Promise<void>;
  now(): Date;
}

/** Outcome of one run. */
export interface DailyDiscoveryResult {
  status: 'ok' | 'corrupt';
  dryRun: boolean;
  candidates: string[];
  switches: Array<Pick<SwitchPlan, 'vendor' | 'family' | 'fromModelId' | 'toModelId'>>;
  newFamilies: string[];
}

const UNVERIFIED_NOTE = '段・料金は未確認（前の版から写した）';

/** Build the deprecated copy of the old row and the new row copied from it. */
function buildRows(plan: SwitchPlan, now: Date): [ModelTierEntry, ModelTierEntry] {
  const { from } = plan;
  const oldVersion = from.modelId.replace(/^claude-[a-z]+-/, '').replace('-', '.');
  const newVersion = plan.toModelId.replace(/^claude-[a-z]+-/, '').replace('-', '.');
  const displayName = from.displayName.includes(oldVersion)
    ? from.displayName.replace(oldVersion, newVersion)
    : `${from.displayName} (${plan.toModelId})`;
  const retired: ModelTierEntry = {
    ...from,
    aliases: [],
    cliAlias: null,
    codexCliModel: null,
    status: 'deprecated',
  };
  const added: ModelTierEntry = {
    ...from,
    modelId: plan.toModelId,
    codexCliModel: from.codexCliModel === null ? null : plan.toModelId,
    displayName,
    notes: `${from.notes}（${from.modelId} の行を写した自動追加）`,
    status: 'current',
    checkedAt: now.toISOString().slice(0, 10),
    sources: [],
    unverified: [...from.unverified, UNVERIFIED_NOTE],
  };
  return [retired, added];
}

/** Write the switch's two rows, keeping every other override row; false when the file is broken. */
function writeSwitch(plan: SwitchPlan, now: Date): boolean {
  // Re-inspected right before writing so a file broken since the first look is never rewritten.
  const current = inspectModelOverrides();
  if (current.state === 'corrupt') return false;
  const [retired, added] = buildRows(plan, now);
  const kept = (current.state === 'ok' ? current.entries : []).filter(
    (e) => e.modelId !== retired.modelId && e.modelId !== added.modelId,
  );
  writeModelOverrides([...kept, retired, added]);
  return true;
}

async function collectIds(deps: DiscoveryDeps): Promise<string[]> {
  const ids = await deps.loadExecutionModelIds(new Date(deps.now().getTime() - WINDOW_MS));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const probed = await Promise.race([
      deps.probeModelIds(),
      new Promise<string[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error('probe timed out')), PROBE_TIMEOUT_MS);
      }),
    ]);
    return [...ids, ...probed];
  } catch (err) {
    log.warn({ err }, '[new-model-discovery] probe failed; using executions only');
    return ids;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function notifyNewFamilies(deps: DiscoveryDeps, ids: string[]): Promise<void> {
  for (const id of ids) {
    const link = `model-new-family:${id}`;
    try {
      if (await deps.hasNotice(link)) continue;
      await deps.notify({
        title: `新しい系統のモデルが見つかりました: ${id}`,
        message: `自動では切り替えません。使うには model-overrides.json に行を手で足してください。料金は未確認です。`,
        link,
        metadata: { modelId: id },
      });
    } catch (err) {
      log.error({ err, modelId: id }, '[new-model-discovery] new-family notice failed');
    }
  }
}

/**
 * Run the daily discovery and switch.
 *
 * @param deps - Dependencies (defaults to the real ones) / 依存（既定は本物）
 * @param options - `dryRun` classifies only and writes nothing / dryRun は判定のみ
 * @returns What was found and switched / 結果
 */
export async function runDailyModelDiscovery(
  deps?: DiscoveryDeps,
  options: { dryRun?: boolean } = {},
): Promise<DailyDiscoveryResult> {
  const d = deps ?? (await import('./new-model-discovery-deps')).createDefaultDeps();
  const dryRun = options.dryRun === true;
  const state = inspectModelOverrides();
  if (state.state === 'corrupt') {
    log.error(
      { reason: state.reason },
      '[new-model-discovery] model-overrides.json is broken; nothing written',
    );
    return { status: 'corrupt', dryRun, candidates: [], switches: [], newFamilies: [] };
  }
  const plan = planModelSwitches(await collectIds(d), getEffectiveTable().rows);
  const result: DailyDiscoveryResult = {
    status: 'ok',
    dryRun,
    candidates: plan.candidates,
    switches: plan.switches.map(({ vendor, family, fromModelId, toModelId }) => ({
      vendor,
      family,
      fromModelId,
      toModelId,
    })),
    newFamilies: plan.newFamilies,
  };
  if (dryRun) return result;

  for (const sw of plan.switches) {
    try {
      // Only the table intent is written here; applySwitch (also the next day's recovery) does the rest.
      recordHistory(d, sw.fromModelId, sw.toModelId, 'table', 'intent');
    } catch (err) {
      log.error({ err, to: sw.toModelId }, '[new-model-discovery] intent not recorded');
    }
  }
  const outcome = await completePending(d, (row, to) =>
    writeSwitch(
      { vendor: '', family: '', fromModelId: row.modelId, toModelId: to, from: row },
      d.now(),
    ),
  );
  if (outcome === 'corrupt') {
    log.error('[new-model-discovery] model-overrides.json became unreadable; switch not written');
    result.status = 'corrupt';
    return result;
  }
  await notifyNewFamilies(d, plan.newFamilies);
  return result;
}
