/**
 * blocked-write-paths.test
 *
 * Keeps the workflow-side block paths (task 1669) on the aggregate writer: scans their sources
 * for reason-less or direct `status: 'blocked'` writes, proves the scan catches such code, and
 * proves one aggregate write leaves exactly one reason row.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeBlockedTaskWithReason } from './blocked-task-write';
import { createBlockedWriteFakeDb, metadataOf } from '../../tests/helpers/blocked-write-fake-db';

const BACKEND_ROOT = join(import.meta.dir, '..', '..');
const FILE_SAVE = 'routes/workflow/handlers/file-save';
const WORKFLOW = 'services/workflow';

const TARGET_FILES = [
  `${FILE_SAVE}/status-transition-apply.ts`,
  `${FILE_SAVE}/status-transition-verify-gate.ts`,
  `${FILE_SAVE}/verify-adversarial-review-fail.ts`,
  `${FILE_SAVE}/verify-commit-pr-gate-blocked.ts`,
  `${FILE_SAVE}/verify-commit-pr-pipeline.ts`,
  `${FILE_SAVE}/verify-commit-pr.ts`,
  `${FILE_SAVE}/verify-pr-not-created-hold.ts`,
  `${FILE_SAVE}/late-fail/transition.ts`,
  `${WORKFLOW}/review-hold-publish.ts`,
  `${WORKFLOW}/review-hold-resolve.ts`,
  `${WORKFLOW}/verify-fallback-jury-fail.ts`,
  `${WORKFLOW}/verify-hard-fail-repair.ts`,
  `${WORKFLOW}/workflow-api-executor-gates.ts`,
  `${WORKFLOW}/workflow-cli-executor-verify-gate.ts`,
  `${WORKFLOW}/workflow-cli-executor-no-change-block.ts`,
  `${WORKFLOW}/workflow-orchestrator-plan-guard.ts`,
  `${WORKFLOW}/workflow-plan-question-guard.ts`,
  `${WORKFLOW}/subtask-completion-handler.ts`,
  `${WORKFLOW}/reviewed-empty-diff.ts`,
  `${WORKFLOW}/requirement-replan-commit.ts`,
  `${WORKFLOW}/requirement-replan-decision.ts`,
  `${WORKFLOW}/requirement-replan-exhausted.ts`,
  `${WORKFLOW}/requirement-review-claim.ts`,
  `${WORKFLOW}/blocked-retry-handoff.ts`,
  `${WORKFLOW}/workflow-reconciler-requeue.ts`,
  `${WORKFLOW}/auto-run/auto-run-hang-backstop-stop.ts`,
  `${WORKFLOW}/auto-run/auto-run-hang-backstop-transition.ts`,
  `${WORKFLOW}/ci-repair-round/publish-default-deps.ts`,
  `${WORKFLOW}/ci-repair-round/ci-repair-publish.ts`,
  `${WORKFLOW}/ci-repair-round/ci-repair-block.ts`,
  `${WORKFLOW}/self-check/self-check-block.ts`,
  `${WORKFLOW}/probe/probe-alert.ts`,
];

/** The `{...}` argument starting at `open`, matched by brace depth. */
function braceBlock(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(open, i + 1);
  }
  return source.slice(open);
}

/** Violations of the aggregate-writer rule in one source text. */
function findViolations(raw: string): string[] {
  const source = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const found: string[] = [];
  if (/\bwriteBlockedTask\s*\(/.test(source)) found.push('legacy-call');
  if (/(import|const)\s*\{[^}]*\bwriteBlockedTask\b[^}]*\}/.test(source))
    found.push('legacy-import');
  if (/\bdata\s*:\s*\{[^{}]*\bstatus\s*:\s*['"]blocked['"]/.test(source))
    found.push('direct-write');
  for (const match of source.matchAll(/\bwriteBlockedStatusDurable\s*\(\s*\{/g)) {
    const block = braceBlock(source, match.index + match[0].length - 1);
    if (!/\breason\s*[:,}]/.test(block)) found.push('durable-without-reason');
  }
  return found;
}

describe('target files', () => {
  test.each(TARGET_FILES)('%s blocks only through the aggregate writer', (file) => {
    expect(findViolations(readFileSync(join(BACKEND_ROOT, file), 'utf8'))).toEqual([]);
  });
});

describe('the scan itself', () => {
  test.each([
    ['legacy-call', 'await writeBlockedTask(prisma, taskId).catch(() => {});'],
    ['legacy-import', "import { writeBlockedTask } from './blocked-task-write';"],
    ['direct-write', "await prisma.task.update({ where: { id }, data: { status: 'blocked' } });"],
    [
      'durable-without-reason',
      "await writeBlockedStatusDurable({ taskId, log, notification: { title: 't' } });",
    ],
  ])('detects %s', (kind, source) => {
    expect(findViolations(source)).toContain(kind);
  });

  test.each([
    ['a where clause', "prisma.task.findMany({ where: { status: 'blocked' } })"],
    ['a broadcast payload', "broadcast('tasks', 'task_updated', { status: 'blocked' })"],
    ['the aggregate writer', 'await writeBlockedTaskWithReason(prisma, input)'],
    ['a durable write with a reason', 'writeBlockedStatusDurable({ taskId, reason: why })'],
    ['a comment', '// writeBlockedTask(prisma, id) was removed'],
  ])('ignores %s', (_label, source) => {
    expect(findViolations(source)).toEqual([]);
  });
});

describe('aggregate writer', () => {
  test('one block leaves exactly one row with cause, reason and taskStatusTo', async () => {
    const fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
    await writeBlockedTaskWithReason(fake.db as never, {
      taskId: 1,
      cause: 'some_check_failed',
      reason: 'check X stopped the task',
      actor: 'system',
      source: 'test',
    });
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe('some_check_failed');
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      reason: 'check X stopped the task',
      taskStatusTo: 'blocked',
    });
  });
});
