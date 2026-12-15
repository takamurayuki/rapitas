/**
 * roadmap-commit-request.test
 *
 * An approved plan reports its adoption under the proposal id with the task ids
 * it created; a plan without a proposal id, or one that created nothing, reports
 * nothing, and a lost report never fails the commit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { postRoadmapCommit } from '../roadmap-commit-request';
import type { Draft } from '../roadmap.types';

let outcomes: Record<string, unknown>[] = [];
let commitBody: unknown = { themeId: 1, projectId: null, taskIds: [5, 6], failedAfter: null };
let outcomeFails = false;

beforeEach(() => {
  outcomes = [];
  outcomeFails = false;
  commitBody = { themeId: 1, projectId: null, taskIds: [5, 6], failedAfter: null };
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url.includes('/proposal-outcome')) {
      outcomes.push(JSON.parse(String(init?.body)));
      return outcomeFails
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({ ok: true } as Response);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(commitBody),
    } as Response);
  });
});
afterEach(() => vi.unstubAllGlobals());

const draft = (extra: Partial<Draft> = {}) =>
  ({
    goal: 'g',
    themeChoice: { kind: 'none' },
    projectChoice: { kind: 'none' },
    steps: [],
    ...extra,
  }) as unknown as Draft;

describe('postRoadmapCommit outcome', () => {
  it('reports adoption with the created task ids', async () => {
    await postRoadmapCommit(draft({ proposalId: 4 }));
    expect(outcomes).toEqual([{ proposalId: 4, outcome: 'adopted', taskIds: [5, 6] }]);
  });

  it('reports nothing without a proposal id', async () => {
    await postRoadmapCommit(draft());
    expect(outcomes).toHaveLength(0);
  });

  it('reports nothing when no task was created', async () => {
    commitBody = { themeId: null, projectId: null, taskIds: [], failedAfter: 0 };
    await postRoadmapCommit(draft({ proposalId: 4 }));
    expect(outcomes).toHaveLength(0);
  });

  it('a partly failed commit is not reported as adopted', async () => {
    commitBody = { themeId: 1, projectId: null, taskIds: [5], failedAfter: 1 };
    await postRoadmapCommit(draft({ proposalId: 4 }));
    expect(outcomes).toHaveLength(0);
  });

  it('a failed report does not fail the commit', async () => {
    outcomeFails = true;
    await expect(postRoadmapCommit(draft({ proposalId: 4 }))).resolves.toMatchObject({
      taskIds: [5, 6],
    });
  });
});
