/**
 * Workflow Handlers — Implementer Self-Check
 *
 * POST /workflow/tasks/:taskId/self-check — the implementer records, for its
 * latest self-verification run, which test covers each scenario row (or why
 * the row does not apply) and why it dismisses a self-review finding (task
 * 1583). The response tells it whether the handoff to the verifier is ready.
 * Only `dismissed` is accepted for a finding: a fix is shown by re-running
 * self-verification, never by saying so. No status transition here — the
 * hold is applied when the implementer's run ends (self-check-apply.ts).
 */
import { existsSync } from 'fs';
import { isAbsolute, join, normalize } from 'path';
import { createLogger } from '../../../../config/logger';
import { isValidEntityId } from '../../../../utils/common/id-validation';
import { isCoverageTestFile } from '../../../../services/agents/verification/coverage-test-files';
import {
  defaultSelfCheckDeps,
  evaluateHandoff,
  saveSelfCheckRecord,
  type SelfCheckDeps,
  type SelfCheckRecord,
} from '../../../../services/workflow/self-check';
import { mergeEntryPreview } from '../../../../services/workflow/entry-point-check/entry-point-preview';

const log = createLogger('routes:workflow:self-check');

/** Shortest dismissal / not-applicable reason that is accepted. */
export const MIN_REASON_CHARS = 10;

/** Minimal Elysia context this handler needs. */
interface SelfCheckContext {
  params: { taskId: string };
  body: unknown;
  set: { status?: number | string };
}

type Parsed = { ok: true; record: SelfCheckRecord } | { ok: false; error: string };

/**
 * Validate the request body shape (pure; file existence is checked separately).
 *
 * @param body - Raw request body / リクエスト本文
 * @returns The record, or the first problem found / 記録または最初の問題
 */
export function parseSelfCheckBody(body: unknown): Parsed {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.runId !== 'string' || !b.runId.trim())
    return { ok: false, error: 'runId is required' };
  if (!Array.isArray(b.rows)) return { ok: false, error: 'rows must be an array' };
  const dismissalsRaw = b.dismissals ?? [];
  if (!Array.isArray(dismissalsRaw)) return { ok: false, error: 'dismissals must be an array' };
  const rows: SelfCheckRecord['rows'] = [];
  for (const r of b.rows as unknown[]) {
    const row = (r ?? {}) as Record<string, unknown>;
    if (typeof row.id !== 'string' || !row.id.trim())
      return { ok: false, error: 'rows[].id is required' };
    const tests = row.tests === undefined ? [] : row.tests;
    if (!Array.isArray(tests) || tests.some((t) => typeof t !== 'string' || !t.trim()))
      return { ok: false, error: `rows[${row.id}].tests must be non-empty strings` };
    const na = typeof row.notApplicable === 'string' ? row.notApplicable.trim() : '';
    if (row.notApplicable !== undefined && na.length < MIN_REASON_CHARS)
      return {
        ok: false,
        error: `rows[${row.id}].notApplicable needs a reason of ${MIN_REASON_CHARS}+ chars`,
      };
    rows.push({
      id: row.id.trim(),
      tests: tests as string[],
      ...(na ? { notApplicable: na } : {}),
    });
  }
  const dismissals: SelfCheckRecord['dismissals'] = [];
  for (const d of dismissalsRaw as unknown[]) {
    const item = (d ?? {}) as Record<string, unknown>;
    if ('fixed' in item || item.action === 'fixed' || item.status === 'fixed')
      return { ok: false, error: 'fixed is not accepted — re-run self-verification to show a fix' };
    if (typeof item.key !== 'string' || !item.key.trim())
      return { ok: false, error: 'dismissals[].key is required' };
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
    if (reason.length < MIN_REASON_CHARS)
      return {
        ok: false,
        error: `dismissals[${item.key}].reason needs ${MIN_REASON_CHARS}+ chars`,
      };
    dismissals.push({ key: item.key.trim(), reason });
  }
  return { ok: true, record: { runId: b.runId.trim(), rows, dismissals } };
}

/**
 * Test paths that are not test files or do not exist in the worktree.
 *
 * @param record - Parsed record / 記録
 * @param worktreePath - Task worktree / worktree
 * @returns Bad paths (empty when all are fine) / 不正なパス
 */
export function invalidTestPaths(record: SelfCheckRecord, worktreePath: string): string[] {
  const bad: string[] = [];
  for (const row of record.rows) {
    for (const t of row.tests ?? []) {
      const rel = normalize(t.replace(/\\/g, '/'));
      const inside = !isAbsolute(rel) && !rel.startsWith('..');
      const exists =
        inside &&
        (existsSync(join(worktreePath, rel)) ||
          existsSync(join(worktreePath, 'rapitas-backend', rel)));
      if (!isCoverageTestFile(t) || !exists) bad.push(t);
    }
  }
  return [...new Set(bad)];
}

/**
 * Record the implementer's self-check and answer whether the handoff is ready.
 *
 * @param ctx - Elysia context / Elysia コンテキスト
 * @param deps - Collaborators (default: the DB) / 協調オブジェクト
 * @returns `{ready, blockers, notes}` or an error payload / 判定またはエラー
 */
export async function handleSelfCheck(
  ctx: SelfCheckContext,
  deps: SelfCheckDeps = defaultSelfCheckDeps(),
  save: typeof saveSelfCheckRecord = saveSelfCheckRecord,
) {
  if (!isValidEntityId(ctx.params.taskId)) {
    ctx.set.status = 400;
    return { success: false, error: 'invalid taskId' };
  }
  const taskId = Number(ctx.params.taskId);
  const parsed = parseSelfCheckBody(ctx.body);
  if (!parsed.ok) {
    ctx.set.status = 400;
    return { success: false, error: parsed.error };
  }
  const worktreePath = await deps.findWorktree(taskId).catch(() => null);
  if (!worktreePath) {
    ctx.set.status = 404;
    return { success: false, error: 'このタスクの worktree が見つかりません。' };
  }
  const bad = invalidTestPaths(parsed.record, worktreePath);
  if (bad.length > 0) {
    ctx.set.status = 400;
    return { success: false, error: 'tests must be existing test files', invalidTests: bad };
  }
  try {
    // Judge as if this record were already stored, then store it with that decision.
    const withRecord: SelfCheckDeps = { ...deps, loadRecord: async () => parsed.record };
    const handoff = await evaluateHandoff(taskId, worktreePath, withRecord);
    // NOTE: Merged here, not in evaluateHandoff — the implementer's post-processing
    // would otherwise hold on these rows before entry-point-hold records its return.
    const entry = await deps.previewEntryPoints?.(taskId, worktreePath);
    const decision = entry ? mergeEntryPreview(handoff.decision, entry) : handoff.decision;
    await save(taskId, parsed.record, decision);
    return { success: true, ...decision };
  } catch (err) {
    log.warn({ err, taskId }, '[self-check] record failed');
    ctx.set.status = 500;
    return { success: false, error: 'self-check could not be recorded' };
  }
}
