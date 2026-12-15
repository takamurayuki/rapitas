/**
 * handoff-defaults
 *
 * Production collaborators of the post-implementer handoff (CI-repair
 * publication, self-check, entry-point check), moved out of
 * workflow-cli-executor-postprocess for the file-size limit. Not responsible for
 * the order they run in.
 */
import { createLogger } from '../../../config/logger';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

/**
 * Publish a CI-repair fix before the verifier (no-op outside a round). An
 * unexpected error stops the round: the fix may be unpublished, and a verifier
 * started anyway would judge the stale failed head (1585).
 *
 * @param taskId - Task whose implementer succeeded / 実装担当が終わったタスク
 * @returns True when the next phase may start / 次の段階へ進んでよければ true
 */
export async function publishCiRepairFixDefault(taskId: number): Promise<boolean> {
  try {
    const { publishCiRepairFixBeforeVerify } = await import('../ci-repair-round');
    return await publishCiRepairFixBeforeVerify(taskId);
  } catch (err) {
    log.error({ err, taskId }, '[WorkflowCLIExecutor] CI-repair publication crashed');
    // NOTE: Task 1599 R1 — was `return true`, which let a crash start the verifier.
    return false;
  }
}

/**
 * The implementer's self-check handoff (task 1583); a crash is failed closed by the caller.
 *
 * @param taskId - Task whose implementer succeeded / 実装担当が終わったタスク
 * @returns `proceed` or `stop` / 進めるか止めるか
 */
export async function selfCheckHandoffDefault(taskId: number): Promise<'proceed' | 'stop'> {
  const { applySelfCheckHandoff } = await import('../self-check/self-check-apply');
  return applySelfCheckHandoff(taskId);
}

/**
 * Fail closed after a handoff crash (task 1583 F1): release + block. Never throws.
 *
 * @param taskId - Task / タスクID
 * @param err - What crashed the handoff / 例外
 */
export async function selfCheckFailClosedDefault(taskId: number, err: unknown): Promise<void> {
  try {
    const { failClosedHandoff } = await import('../self-check/self-check-block');
    await failClosedHandoff(taskId, 'postprocess', err);
  } catch (closeErr) {
    log.error({ err: closeErr, taskId }, '[WorkflowCLIExecutor] Self-check fail-closed crashed');
  }
}

/**
 * The production-entry check (task 1902). Fails open: the diff review still
 * judges the same rows.
 *
 * @param taskId - Task whose implementer succeeded / 実装担当が終わったタスク
 * @returns `proceed` or `stop` / 進めるか止めるか
 */
export async function entryPointHandoffDefault(taskId: number): Promise<'proceed' | 'stop'> {
  try {
    const { runEntryPointCheck } = await import('../entry-point-check/entry-point-hold');
    return (await runEntryPointCheck(taskId)).verdict;
  } catch (err) {
    log.error({ err, taskId }, '[WorkflowCLIExecutor] Entry-point check crashed');
    return 'proceed';
  }
}
