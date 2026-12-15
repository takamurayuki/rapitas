/**
 * Workflow CLI Executor — Session Finalization
 *
 * Terminal-status bookkeeping for the AgentSession a CLI phase created.
 * Does not create sessions or run agents (see workflow-cli-executor.ts).
 */
import { prisma } from '../../config';

/**
 * Drive the AgentSession this phase created to a terminal status.
 *
 * NOTE: the session was created 'active' and nothing ever updated it, so every
 * CLI-driven role left its session 'active' until the orphan sweep relabelled
 * it 'interrupted'. That erased the population every outcome measurement reads
 * (prompt-evolution, role evidence) — task 893. Best-effort by design: a
 * bookkeeping write must never change the phase's own result.
 *
 * @param sessionId - Session opened for this phase. / このフェーズのセッションID
 * @param success - Whether the phase succeeded. / フェーズが成功したか
 */
export async function finalizeAgentSession(
  sessionId: number,
  success: boolean,
  cancelled = false,
): Promise<void> {
  try {
    await prisma.agentSession.updateMany({
      where: {
        id: sessionId,
        status: { in: ['active', 'running'] },
        ...(cancelled
          ? {}
          : {
              agentExecutions: {
                none: { status: { in: ['canceling', 'cancelling', 'cancelled', 'canceled'] } },
              },
            }),
      },
      data: {
        status: cancelled ? 'cancelled' : success ? 'completed' : 'failed',
        lastActivityAt: new Date(),
      },
    });
  } catch {
    /* session bookkeeping is never worth failing (or delaying) the phase for */
  }
}
