/**
 * auto-merge-task-guard.auto-approve.test
 *
 * With plan auto-approve on, a protected-path PR merges without waiting for a
 * person's approval (user decision, 2026-12-05). A person's standing
 * CHANGES_REQUESTED still holds it, and an unreadable setting holds too.
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findUnique: async () => ({ status: 'in-progress', themeId: 1, autoRunExcluded: false }),
    },
    themeAutoRun: { findFirst: async () => ({ enabled: true, status: 'running' }) },
    agentExecution: { findFirst: async () => ({ id: 1, status: 'completed' }) },
    workflowTransition: { findFirst: async () => null },
    assistantAction: { findMany: async () => [] },
  },
}));

const { checkPreMergeDecision } = await import('./auto-merge-task-guard');

const PROTECTED = '.github/workflows/security-scan.yml';
const target = { taskId: 1791, prNumber: 1968, repository: 'owner/repo', cwd: '/wt' };
type Review = { author: string; state: string; commitSha: string | null };
const WAIT = { ok: false, reason: 'awaiting_human_approval' } as const;

const verdict = (autoApprove: () => Promise<boolean>, reviews: Review[] = []) =>
  checkPreMergeDecision(target, {
    fetchState: async () => ({ state: 'OPEN', files: [PROTECTED], headSha: 'h1', reviews }),
    autoApprovesProtected: autoApprove,
  });

describe('protected-path PR with plan auto-approve', () => {
  test('auto-approve on: merges without a person', async () => {
    expect(await verdict(async () => true)).toEqual({ ok: true, headSha: 'h1' });
  });

  test('auto-approve off: waits for a person', async () => {
    expect(await verdict(async () => false)).toEqual(WAIT);
  });

  test('the setting cannot be read: waits (a merge cannot be undone)', async () => {
    expect(
      await verdict(async () => {
        throw new Error('db');
      }),
    ).toEqual(WAIT);
  });

  test('a person requested changes: waits even with auto-approve on', async () => {
    const reviews = [{ author: 'alice', state: 'CHANGES_REQUESTED', commitSha: 'h1' }];
    expect(await verdict(async () => true, reviews)).toEqual(WAIT);
  });
});
