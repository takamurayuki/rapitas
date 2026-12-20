/**
 * viewpoint-shadow-run
 *
 * Entry of the viewpoint shadow: after a production diff review is decided, asks
 * three viewpoint seats (one lightest-tier model, one seat at a time) the same
 * review and stores what each returns. Never touches the production result and
 * never throws. Not responsible for how a reply is checked
 * (viewpoint-shadow-prompt.ts) or stored (viewpoint-shadow-ledger.ts).
 */
import { createLogger } from '../../../../config/logger';
import { getAuxAiMode, sendAIMessage } from '../../../../utils/ai-client';
import { resolveConfiguredVendors } from '../../../ai/model-tier-table/configured-vendors';
import { cliRouteOf, seatableEntries } from '../../../ai/model-tier-table/tier-table';
import { isSafeToSend } from '../candidate-shadow/candidate-shadow-policy';
import { jurorTimeoutMs } from '../juror-call';
import type { LightSeatDiff } from '../light-seat/light-seat-run';
import { classifyReviewDiff } from '../light-seat/review-diff-kind';
import type { TwoSeatRun } from '../two-seat-jury-run';
import { recordViewpointRow, reserveViewpointRun } from './viewpoint-shadow-ledger';
import { buildSeatPrompt, expectedTargets, parseSeatReply } from './viewpoint-shadow-prompt';
import {
  VIEWPOINT_DAILY_CAP,
  VIEWPOINT_SEATS,
  type ProductionFinding,
  type ViewpointShadowRecord,
} from './viewpoint-shadow-types';

const log = createLogger('verification:viewpoint-shadow');

/** The model the seats are asked with. */
export interface ShadowModel {
  modelId: string;
  provider: 'claude' | 'chatgpt';
  cliRoute: 'claude' | 'codex';
  /** Value passed to the CLI as the model. */
  model: string;
}

export interface ViewpointShadowArgs {
  taskId: number;
  diff: LightSeatDiff;
  /** The text the production reviewers were sent. */
  prompt: string;
  /** The criteria and constraints the production review was given. */
  inputs: { acceptanceCriteria: string[]; constraints?: string[] };
  /** The run whose verdict counts; read only. */
  current: TwoSeatRun;
}

/** Everything outside the module a run touches, replaceable in tests. */
export interface ViewpointShadowDeps {
  auxMode: () => string;
  isSafe: (filenames: readonly string[], text: string) => Promise<boolean>;
  resolveModel: () => Promise<ShadowModel | null>;
  ask: (model: ShadowModel, prompt: string) => Promise<string>;
  reserve: (args: { cap: number; taskId: number; diffFingerprint: string }) => Promise<boolean>;
  record: (record: ViewpointShadowRecord) => Promise<void>;
}

/**
 * The lightest-tier model usable on a CLI host: the economy rows reachable now,
 * the smallest model id first so the choice does not drift between runs.
 *
 * @returns The model, or null when none is usable / 使えるモデル（無ければ null）
 */
async function resolveLightestModel(): Promise<ShadowModel | null> {
  const { configured } = await resolveConfiguredVendors('cli');
  const rows = seatableEntries({ vendors: configured, cliOnly: true })
    .filter((e) => e.tier === 'economy')
    .sort((a, b) => a.modelId.localeCompare(b.modelId));
  for (const entry of rows) {
    const route = cliRouteOf(entry);
    if (route === 'codex' && entry.codexCliModel) {
      const { modelId, codexCliModel: model } = entry;
      return { modelId, provider: 'chatgpt', cliRoute: 'codex', model };
    }
    if (route === 'claude') {
      const { modelId } = entry;
      return { modelId, provider: 'claude', cliRoute: 'claude', model: modelId };
    }
  }
  return null;
}

/** The latest model call, kept until it ends: a timed-out call is not cancellable. */
let outstanding: Promise<void> | null = null;

/** Resolves true when `call` ends within `ms`, false otherwise. */
async function endsWithin(call: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Ask the model once, with the same wall-clock cap as a production juror.
 * NOTE: sendAIMessage cannot be cancelled, so a call that timed out may still be
 * running. The next call waits for it (up to one more cap) and is refused when it
 * is still running, so two calls never overlap (4-core host).
 */
async function askShadowModel(model: ShadowModel, prompt: string): Promise<string> {
  const cap = jurorTimeoutMs();
  if (outstanding && !(await endsWithin(outstanding, cap))) {
    throw new Error('previous-call-still-running');
  }
  const call = sendAIMessage({
    provider: model.provider,
    model: model.model,
    cliRoute: model.cliRoute,
    systemPrompt: 'You are a meticulous, skeptical senior code reviewer.',
    // A row per criterion needs more room than the review's 2000 tokens.
    maxTokens: 4000,
    messages: [{ role: 'user', content: prompt }],
  });
  const ended: Promise<void> = call.then(
    () => undefined,
    () => undefined,
  );
  outstanding = ended;
  void ended.then(() => {
    if (outstanding === ended) outstanding = null;
  });
  if (!(await endsWithin(ended, cap))) throw new Error('timeout');
  return (await call).content;
}

const defaultDeps: ViewpointShadowDeps = {
  auxMode: getAuxAiMode,
  isSafe: isSafeToSend,
  resolveModel: resolveLightestModel,
  ask: askShadowModel,
  reserve: reserveViewpointRun,
  record: recordViewpointRow,
};

let deps: ViewpointShadowDeps = defaultDeps;

/**
 * Replace the outside calls. Test-only — never call from production code.
 *
 * @param override - Replacements, or null to restore the real ones / 差し替え（null で戻す）
 */
export function overrideViewpointShadowDeps(override: Partial<ViewpointShadowDeps> | null): void {
  deps = override ? { ...defaultDeps, ...override } : defaultDeps;
}

const pending = new Set<Promise<void>>();
/** Launches run one after another: seats of two reviews never overlap (4-core host). */
let chain: Promise<void> = Promise.resolve();

/** Wait for the shadows started so far. */
export async function flushViewpointShadows(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}

// NOTE: Only our own two messages are kept; any other error is reduced to its class,
// because CLI errors carry stderr/stdout that can hold the input or credentials.
const OWN_FAILURES = new Set(['timeout', 'previous-call-still-running']);
const failureOf = (err: unknown) =>
  err instanceof Error ? (OWN_FAILURES.has(err.message) ? err.message : err.name) : typeof err;

async function shadowAll(
  args: ViewpointShadowArgs,
  base: Omit<
    ViewpointShadowRecord,
    'seat' | 'model' | 'durationMs' | 'outcome' | 'reason' | 'rows'
  >,
): Promise<void> {
  const { taskId, diff, prompt } = args;
  const skip = (reason: string) =>
    deps.record({
      ...base,
      seat: 'all',
      model: null,
      durationMs: null,
      outcome: 'skipped',
      reason,
      rows: [],
    });
  if (classifyReviewDiff(diff.files).kinds.protected) return skip('protected-diff');
  const safe = await deps
    .isSafe(
      diff.files.map((f) => f.filename),
      prompt,
    )
    .catch(() => false);
  if (!safe) return skip('unsafe-input');
  const { acceptanceCriteria, constraints } = args.inputs;
  const targets = expectedTargets(acceptanceCriteria, constraints);
  if (targets.length === 0) return skip('no-targets');
  const model = await deps.resolveModel().catch(() => null);
  if (!model) return skip('no-economy-model');
  const reserved = await deps
    .reserve({ cap: VIEWPOINT_DAILY_CAP, taskId, diffFingerprint: base.diffFingerprint })
    .catch((err) => {
      log.warn({ taskId, failure: failureOf(err) }, '[viewpoint-shadow] reservation failed');
      return null;
    });
  if (reserved === null) return skip('reservation-failed');
  if (!reserved) return skip('daily-cap');

  for (const seat of VIEWPOINT_SEATS) {
    const startedAt = Date.now();
    const seatBase = { ...base, seat, model: model.modelId };
    try {
      const reply = await deps.ask(model, buildSeatPrompt(prompt, seat, targets));
      const durationMs = Date.now() - startedAt;
      // The reply is stored, so it is screened like the text that was sent.
      if (!(await deps.isSafe([], reply))) {
        await deps.record({
          ...seatBase,
          durationMs,
          outcome: 'failed',
          reason: 'unsafe-response',
          rows: [],
        });
        continue;
      }
      const parsed = parseSeatReply(reply, targets);
      await deps.record({
        ...seatBase,
        durationMs,
        outcome: parsed.outcome,
        reason: parsed.reason,
        rows: parsed.rows,
      });
    } catch (err) {
      // One seat's failure must not cost the others their run.
      log.warn({ taskId, seat, failure: failureOf(err) }, '[viewpoint-shadow] seat failed');
      await deps.record({
        ...seatBase,
        durationMs: Date.now() - startedAt,
        outcome: 'failed',
        reason: failureOf(err),
        rows: [],
      });
    }
  }
}

/**
 * Start the viewpoint shadow for one finished review. Returns at once and never
 * throws; the work is queued behind earlier shadows.
 *
 * Runs only on a CLI host. A diff with protected files, unsafe input, no usable
 * lightest-tier model, no criteria, or a spent daily cap runs nothing and is
 * recorded once as skipped. NOTE: `juryRunId` stays null — production does not
 * return the id of its review record, and production is not changed for it.
 *
 * @param args - Task, diff, sent text, criteria and the decided run / タスク・差分・本文・条件・確定した結果
 */
export function startViewpointShadow(args: ViewpointShadowArgs): void {
  try {
    const { files, diffFingerprint } = args.diff;
    if (files.length === 0 || !args.prompt || deps.auxMode() !== 'cli') return;
    // Copied now: the caller goes on to post-filter the result.
    const productionFindings = structuredClone(
      (args.current.result.findings ?? []) as unknown as ProductionFinding[],
    );
    const base = {
      taskId: args.taskId,
      juryRunId: null,
      reviewedAt: new Date().toISOString(),
      diffFingerprint: diffFingerprint ?? '',
      productionFindings,
    };
    const job: Promise<void> = chain
      .then(() => shadowAll(args, base))
      .catch((err) =>
        log.warn({ taskId: args.taskId, failure: failureOf(err) }, '[viewpoint-shadow] failed'),
      )
      .finally(() => pending.delete(job));
    chain = job;
    pending.add(job);
  } catch (err) {
    log.warn({ taskId: args.taskId, failure: failureOf(err) }, '[viewpoint-shadow] not started');
  }
}
