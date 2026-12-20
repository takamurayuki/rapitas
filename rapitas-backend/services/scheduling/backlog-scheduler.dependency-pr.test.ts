/**
 * backlog-scheduler.dependency-pr.test
 *
 * Locks the registration of the dependency_pr_fix_tasks job kind: kind list,
 * default schedule and label. Split from backlog-scheduler.test.ts for size.
 */
import { describe, it, expect } from 'bun:test';
import { BACKLOG_JOB_KINDS, DEFAULTS, normalizeJobKind } from './backlog-schedule-service';
import { BACKLOG_JOB_LABELS } from './backlog-job-labels';

describe('dependency_pr_fix_tasks registration', () => {
  it('BACKLOG_JOB_KINDS includes dependency_pr_fix_tasks', () => {
    expect(BACKLOG_JOB_KINDS).toContain('dependency_pr_fix_tasks');
    expect(normalizeJobKind('dependency_pr_fix_tasks')).toBe('dependency_pr_fix_tasks');
  });

  it('is a daily job at 10:00, on by default, with a label', () => {
    expect(DEFAULTS.dependency_pr_fix_tasks).toEqual({
      enabled: true,
      frequency: 'daily',
      hour: 10,
      weekday: 1,
    });
    expect(BACKLOG_JOB_LABELS.dependency_pr_fix_tasks).toBe('失敗した依存 PR を直すタスクの起票');
  });
});
