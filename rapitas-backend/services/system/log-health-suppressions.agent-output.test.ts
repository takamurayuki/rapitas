/**
 * log-health-suppressions.agent-output.test
 *
 * Lines that only echo what an agent's own process printed or how it exited
 * must not become concerns (2026-12-05: they were most of the raw log-line
 * concerns removed from the backlog). Backend faults under other wordings stay
 * visible.
 */
import { describe, test, expect } from 'bun:test';
import { classifyLogSignature } from './log-health-suppressions';

describe('agent process output echoed into the backend log', () => {
  test.each([
    ['execution-file-logger', '[ExecLog:#] [stderr] [Command] rg -n AgentExecution …'],
    ['execution-file-logger', '[ExecLog:#] [stderr] [Command] | grep …'],
    ['codex-cli-agent', 'プロセスがコード # で終了しました s/workflow-handlers-resume.ts'],
    ['gemini-cli-agent', 'プロセスがコード # で終了しました'],
  ])('%s: %s is suppressed with a reason', (name, msg) => {
    const v = classifyLogSignature(name, msg);
    expect(v.suppressed).toBe(true);
    expect(v.because).toBeTruthy();
  });

  test('backend errors stay visible', () => {
    expect(
      classifyLogSignature('execution-file-logger', '[ExecLog:#] Failed to write execution log')
        .suppressed,
    ).toBe(false);
    expect(
      classifyLogSignature(
        'WorkflowOrchestrator',
        'Error in planner: Invalid `ctx.prisma.agentExecution`',
      ).suppressed,
    ).toBe(false);
  });
});
