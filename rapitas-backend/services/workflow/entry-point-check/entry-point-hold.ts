/**
 * entry-point-hold
 *
 * The I/O side of the production-entry check (task 1902): read the plan and the
 * changed test files, send the implementer back before the verifier for rows no
 * test mentions (once per row per task), and word that reason for the next
 * implementer. The matching itself is pure (entry-point-match.ts).
 */
import { join } from 'node:path';
import { createLogger } from '../../../config/logger';
import { isCoverageTestFile } from '../../agents/verification/coverage-test-files';
import { parseEntryPoints, type EntryPointRow } from '../entry-point-table';
import {
  ENTRY_POINT_HOLD_CAUSE,
  defaultEntryPointCheckDeps,
  type EntryPointCheckDeps,
  type EntryPointCheckResult,
  type EntryPointSkipReason,
  type HoldOutcome,
} from './entry-point-deps';
import { evaluateEntryRows, rowKey } from './entry-point-match';

const log = createLogger('workflow:entry-point-check');

/**
 * Check the implementer's changed tests against the plan's entry-point rows.
 * Everything that cannot be established passes (the diff review still runs);
 * never throws.
 *
 * @param taskId - Task whose implementer just succeeded / 実装担当が終わったタスク
 * @param deps - Collaborators (default: DB and git) / 協調オブジェクト
 * @returns `proceed` to start the verifier, `stop` to stay out of it / 進めるか止めるか
 */
export async function runEntryPointCheck(
  taskId: number,
  deps: EntryPointCheckDeps = defaultEntryPointCheckDeps(),
): Promise<EntryPointCheckResult> {
  const PROCEED = { verdict: 'proceed' } as const;
  const skip = async (reason: EntryPointSkipReason, rows: EntryPointRow[], err?: unknown) => {
    log.warn({ err, taskId, reason, rows: rows.length }, '[entry-point] not checked');
    await deps
      .recordSkip(taskId, reason, rows)
      .catch((error) => log.warn({ err: error, taskId }, '[entry-point] skip not recorded'));
  };
  let reason: EntryPointSkipReason = 'plan_unreadable';
  let rows: EntryPointRow[] = [];
  let missing: EntryPointRow[];
  try {
    const table = parseEntryPoints(await deps.readPlan(taskId));
    if (table.status !== 'ok') return PROCEED;
    rows = table.rows;
    reason = 'status_unreadable';
    if ((await deps.readStatus(taskId)) !== 'in_progress') return PROCEED;
    reason = 'worktree_unavailable';
    const worktreePath = await deps.findWorktree(taskId);
    if (!worktreePath) {
      await skip(reason, rows);
      return PROCEED;
    }
    reason = 'diff_unreadable';
    const tests = (await deps.changedFiles(taskId, worktreePath)).filter(
      (file) => file.status !== 'deleted' && isCoverageTestFile(file.filename),
    );
    // No test at all is the coverage gate's finding, not this check's.
    if (tests.length === 0) return PROCEED;
    reason = 'test_unreadable';
    const contents = await Promise.all(
      tests.map((file) => deps.readTestFile(join(worktreePath, file.filename))),
    );
    const evaluated = evaluateEntryRows(rows, contents);
    if (evaluated.unchecked.length > 0) await skip('no_checkable_name', evaluated.unchecked);
    missing = evaluated.missing;
  } catch (err) {
    await skip(reason, rows, err);
    return PROCEED;
  }
  if (missing.length === 0) return PROCEED;

  const at = new Date();
  let entry: 'plan_approved' | 'research_done';
  let outcome: HoldOutcome;
  try {
    entry = await deps.entryStatus(taskId);
    const held = missing.map((row) => ({ ...row, key: rowKey(row) }));
    outcome = await deps.holdOnce(taskId, held, entry, at);
  } catch (err) {
    log.error({ err, taskId }, '[entry-point] return could not be recorded — not returning');
    const status = await deps.readStatus(taskId).catch(() => 'in_progress');
    return status === 'in_progress' ? PROCEED : { verdict: 'stop' };
  }
  if (outcome.kind === 'already') {
    log.info({ taskId }, '[entry-point] rows were returned once — left to the diff review');
    return PROCEED;
  }
  if (outcome.kind === 'moved') return { verdict: 'stop' };
  await deps
    .resume(taskId, entry, at)
    .catch((err) => log.warn({ err, taskId }, '[entry-point] runner resume failed'));
  log.info({ taskId, rows: outcome.rows.length }, '[entry-point] returned to the implementer');
  return { verdict: 'stop', entryStatus: entry };
}

/**
 * The section naming the rows of the latest return, for the next implementer.
 * Empty once a verification round or a new plan came after it.
 *
 * @param taskId - Task / タスクID
 * @param language - Output language / 出力言語
 * @returns Markdown section, or '' / 節（無ければ空）
 */
export async function buildEntryPointHoldSection(
  taskId: number,
  language: 'ja' | 'en',
): Promise<string> {
  try {
    const { prisma } = await import('../../../config/database');
    const recent = await prisma.workflowTransition.findMany({
      where: { taskId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
      select: { cause: true, toStatus: true, metadata: true },
    });
    const at = recent.findIndex((t) => t.cause === ENTRY_POINT_HOLD_CAUSE);
    if (at < 0) return '';
    const superseded = recent
      .slice(0, at)
      .some(
        (t) =>
          t.cause.startsWith('verify') ||
          t.toStatus === 'verify_done' ||
          t.toStatus === 'plan_created',
      );
    if (superseded) return '';
    const { rows } = JSON.parse(String(recent[at]!.metadata)) as { rows: EntryPointRow[] };
    const ja = language === 'ja';
    return [
      ja
        ? '## 本番の入口を通すテストが無いため、検証に進めなかった行'
        : '## Rows held before the verifier: no test goes through the production entry',
      ja
        ? '差分のテストに、次の行の入口の名前が現れません。部品を直接呼ぶテストではなく、入口から呼ぶテストを書いてください。'
        : "No changed test mentions these rows' entry. Write a test that calls the entry, not the part.",
      ...rows.map((row) =>
        ja
          ? `- 部品: ${row.component} / 本番の入口: ${row.entry} / テスト名: ${row.test}`
          : `- Part: ${row.component} / Entry: ${row.entry} / Test: ${row.test}`,
      ),
    ].join('\n');
  } catch (err) {
    log.warn({ err, taskId }, '[entry-point] hold section unavailable');
    return '';
  }
}
