/**
 * issue-task-decision tests: the boundary table rows that decide filing and listing.
 */
import { describe, expect, test } from 'bun:test';
import { buildTaskFromIssue, FIXED_CRITERION, goalFor } from './issue-task-body';
import { syncIssuesToTasks, type IssueTaskDeps } from './issue-task-sync';
import {
  decideIssueActions,
  normalizeRepoUrl,
  type LinkedTaskState,
  type OpenIssue,
} from './issue-task-decision';

const NOW = Date.parse('2026-12-16T00:00:00Z');
const DAY = 86_400_000;
const iso = (ageMs: number) => new Date(NOW - ageMs).toISOString();
const issue = (n: number, labels: string[], ageMs = 0): OpenIssue => ({
  number: n,
  title: `t${n}`,
  body: '',
  labels,
  updatedAt: iso(ageMs),
});
const none = new Map<number, LinkedTaskState>();

describe('decision', () => {
  test('decision: no issues yields nothing', () => {
    expect(decideIssueActions([], none, NOW)).toEqual({ toCreate: [], reviewList: [] });
  });
  test('decision: labeled without task is created', () => {
    const r = decideIssueActions([issue(1, ['rapitas:task'])], none, NOW);
    expect(r.toCreate.map((i) => i.number)).toEqual([1]);
    expect(r.reviewList).toEqual([]);
  });
  test('decision: labeled with open task is skipped', () => {
    const r = decideIssueActions(
      [issue(1, ['rapitas:task'], 30 * DAY)],
      new Map([[1, 'open']]),
      NOW,
    );
    expect(r).toEqual({ toCreate: [], reviewList: [] });
  });
  test('decision: labeled with done task is listed', () => {
    const r = decideIssueActions([issue(1, ['rapitas:task'])], new Map([[1, 'done']]), NOW);
    expect(r.toCreate).toEqual([]);
    expect(r.reviewList).toMatchObject([{ number: 1, reason: 'done_but_open', hasTask: true }]);
  });
  test('decision: unlabeled stale is listed', () => {
    const r = decideIssueActions([issue(2, [], 20 * DAY)], new Map([[2, 'open']]), NOW);
    expect(r.toCreate).toEqual([]);
    expect(r.reviewList).toMatchObject([
      { number: 2, ageDays: 20, hasTask: true, reason: 'stale_unlabeled' },
    ]);
  });
  test('decision: unlabeled without task is listed with hasTask false', () => {
    const r = decideIssueActions([issue(2, [], 20 * DAY)], none, NOW);
    expect(r.reviewList[0]?.hasTask).toBe(false);
  });
  test('decision: 14-day boundary is inclusive', () => {
    const just = decideIssueActions([issue(3, [], 14 * DAY - 3_600_000)], none, NOW);
    const exact = decideIssueActions([issue(4, [], 14 * DAY)], none, NOW);
    expect(just.reviewList).toEqual([]);
    expect(exact.reviewList.map((e) => e.number)).toEqual([4]);
  });
  test('decision: security-backlog is excluded', () => {
    const r = decideIssueActions(
      [issue(5, ['security-backlog'], 40 * DAY), issue(6, ['rapitas:task', 'security-backlog'])],
      new Map([[6, 'done']]),
      NOW,
    );
    expect(r).toEqual({ toCreate: [], reviewList: [] });
  });
  test('decision: label match is exact', () => {
    const r = decideIssueActions([issue(7, ['Rapitas:Task', 'rapitas:task2'])], none, NOW);
    expect(r.toCreate).toEqual([]);
  });
  test('decision: invalid updatedAt is never stale', () => {
    const bad = { ...issue(8, []), updatedAt: 'nope' };
    expect(decideIssueActions([bad], none, NOW).reviewList).toEqual([]);
  });
  test('decision: fresh unlabeled is not listed', () => {
    expect(decideIssueActions([issue(9, ['bug'], DAY)], none, NOW).reviewList).toEqual([]);
  });
});

describe('normalizeRepoUrl', () => {
  test('equates https, ssh and scp spellings', () => {
    const want = 'github.com/owner/repo';
    for (const u of [
      'https://github.com/Owner/Repo.git',
      'https://github.com/owner/repo/',
      'git@github.com:owner/repo.git',
      'ssh://git@github.com/owner/repo',
    ]) {
      expect(normalizeRepoUrl(u)).toBe(want);
    }
  });
});

// The three rows of the boundary table that sit outside decideIssueActions itself, pinned here
// so all eight rows live in one file.
describe('boundary table rows outside the pure decision', () => {
  const quiet = (
    over: Partial<IssueTaskDeps>,
  ): { deps: IssueTaskDeps; made: number[]; sent: string[] } => {
    const made: number[] = [];
    const sent: string[] = [];
    const deps: IssueTaskDeps = {
      fetchIssues: async () => ({ ok: true, issues: [] }),
      findTaskStates: async () => new Map(),
      resolveThemeId: async () => ({ themeId: 1 }),
      createTask: async (_s, n) => (made.push(n), n),
      hasRecentReview: async () => false,
      notifyReview: async (t) => void sent.push(t),
      now: () => NOW,
      ...over,
    };
    return { deps, made, sent };
  };
  test('table row: whatever the body says, goals are the fixed text and the title, criterion is fixed', () => {
    for (const body of [
      '',
      '自由文のみ',
      '## 完了条件\n- 本文の完了条件',
      '## Goals\n- 本文のゴール',
    ]) {
      const t = buildTaskFromIssue({ ...issue(1, ['rapitas:task']), body });
      expect(t.goals).toEqual([goalFor('t1')]);
      expect(t.acceptanceCriteria).toEqual([FIXED_CRITERION]);
    }
  });
  test('table row: gh failure files nothing and notifies nothing', async () => {
    const q = quiet({ fetchIssues: async () => ({ ok: false, reason: 'boom' }) });
    await syncIssuesToTasks(q.deps);
    expect(q.made).toEqual([]);
    expect(q.sent).toEqual([]);
  });
  test('table row: an empty weekly list sends no notification', async () => {
    const q = quiet({});
    expect((await syncIssuesToTasks(q.deps)).reviewSent).toBe(false);
    expect(q.sent).toEqual([]);
  });
});
