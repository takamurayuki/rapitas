/**
 * candidate-shadow-policy
 *
 * Decides whether a candidate model may be run in the shadow: operator
 * settings, deterministic sampling, which candidate ids have a route, "never the
 * implementer's own vendor", and no secret in what would be sent. Not
 * responsible for the daily cap (candidate-shadow-ledger.ts) or for asking.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../../../../config/logger';
import { AGY_MODEL_RE } from '../../../../utils/ai-client/agy-cli-args';
import { executorRefOf } from '../../../ai/model-tier-table/executor-ref';
import { findModelEntry, type ModelVendor } from '../../../ai/model-tier-table/tier-table';
import { NOT_REVIEW_COST_ROW } from '../../review-cost-rows';
import type { JurorSpec } from '../jury-panel';
import { CANDIDATE_DEFAULT_DAILY_CAP, type CandidateShadowConfig } from './candidate-shadow-types';

const log = createLogger('verification:candidate-shadow');

// NOTE: Matched as text before conversion — Number() would accept '0x1' or '5e-1'.
const RATE_RE = /^(?:0(?:\.\d*)?|\.\d+|1(?:\.0*)?)$/;
/** The model id reaches the CLI's argv, so it must not look like an option. */
const CANDIDATE_RE = /^(codex|claude|agy):([A-Za-z0-9][A-Za-z0-9._-]*)$/;
const OPENAI_ID_RE = /^(?:gpt-|codex|o\d)/i;
/** The content screen skips larger files, so a larger input cannot be cleared. */
const MAX_SCANNED_BYTES = 512 * 1024;

/**
 * Read the operator settings. A value that cannot be read runs nothing.
 *
 * @param env - Environment / 環境変数
 * @returns Rate, daily cap and candidate ids / 割合・上限・候補
 */
export function readCandidateShadowConfig(
  env: Record<string, string | undefined> = process.env,
): CandidateShadowConfig {
  const rate = (env.RAPITAS_CANDIDATE_SHADOW_RATE ?? '').trim();
  const cap = (env.RAPITAS_CANDIDATE_SHADOW_DAILY_CAP ?? '').trim();
  const candidates = (env.RAPITAS_CANDIDATE_SHADOW_CANDIDATES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const limit = /^\d+$/.test(cap) && Number.isSafeInteger(Number(cap)) ? Number(cap) : 0;
  return {
    rate: RATE_RE.test(rate) ? Number(rate) : 0,
    dailyCap: cap === '' ? CANDIDATE_DEFAULT_DAILY_CAP : limit,
    candidates: [...new Set(candidates)],
  };
}

/**
 * Whether a review is picked for the shadow. Derived from the inputs, not
 * random, so a re-run of the same diff decides the same way.
 *
 * @param taskId - Task under review / 対象タスク
 * @param diffFingerprint - Identity of the reviewed diff / 差分の指紋
 * @param rate - Share to pick, 0..1 / 抜き取り割合
 * @returns True when picked / 対象なら true
 */
export function isSampledForCandidates(
  taskId: number,
  diffFingerprint: string,
  rate: number,
): boolean {
  const hash = createHash('sha256').update(`candidate:${taskId}:${diffFingerprint}`).digest();
  return hash.readUInt32BE(0) / 2 ** 32 < rate;
}

/** A candidate id resolved to the seat it would be asked as. */
export interface CandidateModel {
  vendor: ModelVendor;
  spec: JurorSpec;
}

/**
 * Resolve a candidate id. Only the Claude, Codex and Antigravity (`agy`) CLI
 * routes exist; any other id is left unrun.
 *
 * NOTE: The label is prefixed so a candidate's timeouts never rest the
 * production seat running the same model (juror-call.ts keys health by label).
 *
 * @param key - Candidate id (`codex:<model>` / `claude:<alias>` / `agy:<model>`) / 候補の識別子
 * @returns The seat, or null when there is no route / 経路が無ければ null
 */
export function resolveCandidate(key: string): CandidateModel | null {
  const parsed = CANDIDATE_RE.exec(key);
  if (!parsed) return null;
  const [, route, id] = parsed;
  if (route === 'agy') {
    if (!AGY_MODEL_RE.test(id!)) return null;
    return {
      vendor: 'google',
      spec: { provider: 'gemini', cliRoute: 'agy', model: id!, label: `candidate:agy:${id}` },
    };
  }
  const entry = findModelEntry(id);
  if (route === 'codex') {
    const model = entry
      ? entry.vendor === 'openai'
        ? entry.codexCliModel
        : null
      : OPENAI_ID_RE.test(id!)
        ? id!
        : null;
    if (!model) return null;
    return {
      vendor: 'openai',
      spec: { provider: 'chatgpt', cliRoute: 'codex', model, label: `candidate:codex:${model}` },
    };
  }
  // The Claude CLI takes an alias, so only a current row is what its id says.
  if (entry?.vendor !== 'anthropic' || !entry.cliAlias || entry.status !== 'current') return null;
  return {
    vendor: 'anthropic',
    spec: {
      provider: 'claude',
      cliRoute: 'claude',
      model: entry.modelId,
      label: `candidate:claude:${entry.cliAlias}`,
    },
  };
}

/**
 * Whether a candidate is from another vendor than everyone who implemented.
 *
 * @param vendor - Candidate vendor / 候補の会社
 * @param implementers - Implementer vendors, null when unknown / 実装の会社（不明は null）
 * @returns False when unknown / 不明なら false
 */
export function isIndependentOfImplementers(
  vendor: ModelVendor,
  implementers: ReadonlySet<ModelVendor> | null,
): boolean {
  return implementers !== null && !implementers.has(vendor);
}

/**
 * Vendors of every implementer run of a task. Never throws.
 *
 * NOTE: Not resolveExecutor(): it returns only the strongest run, which hides a
 * second vendor that also wrote part of the diff.
 *
 * @param taskId - Task under review / 対象タスク
 * @returns The vendors, or null when any run cannot be attributed / 不明なら null
 */
export async function loadImplementerVendors(taskId: number): Promise<Set<ModelVendor> | null> {
  try {
    const { prisma } = await import('../../../../config/database');
    const runs = await prisma.agentExecution.findMany({
      where: {
        ...NOT_REVIEW_COST_ROW,
        session: { mode: 'workflow-implementer', config: { taskId } },
      },
      select: { modelName: true },
    });
    const vendors = new Set<ModelVendor>();
    for (const run of runs) {
      const { vendor } = executorRefOf(run.modelName);
      if (!vendor) return null;
      vendors.add(vendor);
    }
    return vendors.size > 0 ? vendors : null;
  } catch (err) {
    log.warn({ err, taskId }, '[candidate-shadow] implementer lookup failed');
    return null;
  }
}

/**
 * Whether a review input may be sent to a candidate: the pre-save secret screen
 * over the changed file names and over the exact text that would be sent. The
 * input is never edited.
 *
 * @param filenames - Changed paths of the reviewed diff / 変更パス
 * @param prompt - Text that would be sent / 送る本文
 * @returns False on a hit or when the text is too large to screen / 検出・検査不能は false
 * @throws {Error} When the screen cannot be run / 検査を実行できない場合
 */
export async function isSafeToSend(filenames: readonly string[], prompt: string): Promise<boolean> {
  if (Buffer.byteLength(prompt) > MAX_SCANNED_BYTES) return false;
  const { scanForSecrets } = await import('../check-catalog/presave-scan');
  const dir = await mkdtemp(join(tmpdir(), 'rapitas-candidate-input-'));
  try {
    // Names first, while the directory is empty: nothing is read for them.
    const names = filenames.flatMap((f) => f.split(/ (?:=>|->) /));
    if ((await scanForSecrets(dir, names)).length > 0) return false;
    // The screen reads files, so the text is put in one for the length of the call.
    await writeFile(join(dir, 'input.txt'), prompt, 'utf8');
    return (await scanForSecrets(dir, ['input.txt'])).length === 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
