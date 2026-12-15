/**
 * selection-reuse-cache
 *
 * Reuses a theme's "nothing selectable" candidate selection while every
 * input is unchanged (task 1673). The 12 s tick used to re-read and re-judge
 * every candidate (≈40) against the running tasks each time, only to refuse
 * all of them again. Only refusals are stored: a selection that picks a task
 * has side effects (reservation, enqueue, re-check mark) and always runs.
 * Not responsible for logging the refusals — callers keep doing that.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import type { SelectionResult } from '../auto-run-selection-types';
import { timeStage } from '../tick/tick-stage-timer';
import { consumeNewlyAged } from '../auto-run-wait-aging';
import {
  readSelectionFingerprint,
  type FingerprintInput,
  type SelectionFingerprint,
} from './selection-fingerprint';
import type { FilterReuseContext, ImportFact } from './selection-reuse-types';

/** Working-tree answers (import relation, broad folder) are re-asked this often. */
export const WORKTREE_RECHECK_MS = 60_000;

/** Reasons whose result may be stored (the filter judged every candidate). */
const REUSABLE_REASONS = new Set(['parallel_conflict', 'all_overlap_deferred']);

interface Entry {
  fingerprint: string;
  result: SelectionResult;
  dependencyStatuses: Map<number, string | null>;
  broadDirectories: Map<string, boolean>;
  imports: ImportFact[];
  context: FilterReuseContext;
  checkedAt: number;
}

interface ReuseOptions {
  enabled: boolean;
  now: () => number;
}

const DEFAULT_OPTIONS: ReuseOptions = { enabled: true, now: () => Date.now() };
let options: ReuseOptions = { ...DEFAULT_OPTIONS };
// Per client so test doubles never share entries; one entry per theme and role.
let store = new WeakMap<object, Map<string, Entry>>();

/**
 * Override the switch or clock (tests and the before/after measurement).
 *
 * @param next - Fields to override / 差し替える値
 */
export function configureSelectionReuse(next: Partial<ReuseOptions>): void {
  options = { ...options, ...next };
}

/** Back to the defaults and forget every stored result. */
export function resetSelectionReuse(): void {
  options = { ...DEFAULT_OPTIONS };
  store = new WeakMap();
}

/** Arguments of {@link selectWithReuse}. */
export interface SelectWithReuseArgs {
  input: FingerprintInput;
  /** The filter's context; null = reuse is not possible for this call. */
  context: FilterReuseContext | null;
  /** The selection itself (unchanged behaviour). / 従来の選定 */
  run: () => Promise<SelectionResult>;
}

/**
 * Run a selection, or return the stored refusal when nothing it depends on
 * changed. The returned value is a copy the caller may mutate.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param args - Fingerprint inputs, the filter context and the selection / 入力と選定
 * @returns The selection result / 選定結果
 */
export async function selectWithReuse(
  prisma: PrismaClient,
  args: SelectWithReuseArgs,
): Promise<SelectionResult> {
  if (!options.enabled || !args.context) return args.run();
  const entries = entriesOf(prisma);
  const key = `${args.input.themeId}:${args.input.role}`;
  const before = await readFingerprint(prisma, args.input);
  if (!before) {
    entries.delete(key);
    return args.run();
  }
  const entry = entries.get(key);
  // Task 1820: a candidate that just aged must be judged again; the fingerprint has no clock.
  const agedNow = consumeNewlyAged(args.input.themeId, args.input.role);
  if (!agedNow && entry && entry.fingerprint === before.key && (await stillValid(prisma, entry))) {
    return structuredClone(entry.result);
  }
  entries.delete(key);

  const result = await args.run();
  if (!isStorable(result, args.context, before)) return result;
  // A write during the judgement could have mixed two states into the result.
  const after = await readFingerprint(prisma, args.input);
  if (after?.key !== before.key) return result;
  const facts = args.context.facts;
  entries.set(key, {
    fingerprint: before.key,
    result: structuredClone(result),
    dependencyStatuses: new Map(facts.dependencyStatuses),
    broadDirectories: new Map(facts.broadDirectories),
    imports: facts.imports.map((f) => ({ ...f })),
    context: args.context,
    checkedAt: options.now(),
  });
  return result;
}

function entriesOf(prisma: PrismaClient): Map<string, Entry> {
  let entries = store.get(prisma);
  if (!entries) {
    entries = new Map();
    store.set(prisma, entries);
  }
  return entries;
}

async function readFingerprint(
  prisma: PrismaClient,
  input: FingerprintInput,
): Promise<SelectionFingerprint | null> {
  return timeStage('fingerprint', () => readSelectionFingerprint(prisma, input)).catch(() => null);
}

function isStorable(
  result: SelectionResult,
  context: FilterReuseContext,
  fingerprint: SelectionFingerprint,
): boolean {
  if (result.found || !REUSABLE_REASONS.has(result.reason)) return false;
  if (result.rejected?.some((r) => r.reason === 'filter_error')) return false;
  // Task 1600: a parked wait can end by time (operator hold, overlap ceiling) or by a PR or mark
  // the fingerprint does not read, so a refusal that names one is judged again every tick.
  if (result.rejected?.some((r) => r.reason.startsWith('parked_'))) return false;
  // Task 1777: a solo wait ends by elapsed time, which the fingerprint does not read.
  if (result.rejected?.some((r) => r.reason.startsWith('solo_wait'))) return false;
  if (context.facts.degraded) return false;
  // readWorkflowFile turns a failed query into null: a plan row that exists
  // but was read as null means the judgement used a missing plan by mistake.
  for (const id of context.facts.planNullTaskIds) {
    if (fingerprint.planTaskIds.has(id)) return false;
  }
  return true;
}

/** Facts outside the fingerprint: named dependency states, then the working tree. */
async function stillValid(prisma: PrismaClient, entry: Entry): Promise<boolean> {
  return timeStage('fingerprint', async () => {
    try {
      const ids = [...entry.dependencyStatuses.keys()];
      if (ids.length > 0) {
        const rows = await prisma.task.findMany({
          where: { id: { in: ids } },
          select: { id: true, status: true },
        });
        const now = new Map<number, string | null>(ids.map((id) => [id, null]));
        for (const r of rows) now.set(r.id, r.status);
        for (const [id, status] of entry.dependencyStatuses) {
          if (now.get(id) !== status) return false;
        }
      }
      const at = options.now();
      if (at - entry.checkedAt < WORKTREE_RECHECK_MS) return true;
      if (!(await worktreeUnchanged(entry))) return false;
      entry.checkedAt = at;
      return true;
    } catch {
      return false;
    }
  });
}

async function worktreeUnchanged(entry: Entry): Promise<boolean> {
  const { cwd, recheckBroad, recheckImport } = entry.context;
  if (cwd && entry.broadDirectories.size > 0) {
    const isBroad = recheckBroad(cwd);
    for (const [dir, broad] of entry.broadDirectories) {
      if (isBroad(dir) !== broad) return false;
    }
  }
  for (const f of entry.imports) {
    if ((await recheckImport(f.cwd, f.a, f.b)) !== f.related) return false;
  }
  return true;
}
