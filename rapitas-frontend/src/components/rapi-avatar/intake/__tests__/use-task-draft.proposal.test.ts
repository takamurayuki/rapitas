/**
 * use-task-draft.proposal.test
 *
 * How a task card ends is reported under its proposal id: adopted when it is
 * filed, declined when it is discarded still open. Clearing the card after a
 * successful create is not a decline, and a lost report never breaks either act.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

import { useTaskDraft } from '../use-task-draft';
import type { TaskDraft } from '../task-draft-types';

const DRAFT: TaskDraft = {
  proposalId: 9,
  title: 'アバターを直す',
  themeId: 1,
  themeCandidates: [{ id: 1, name: 'rapitas' }],
  missing: [],
  reasons: { theme: { code: 'matchedThemeName', value: 'rapitas' } },
};

let outcomes: Record<string, unknown>[] = [];
let outcomeFails = false;

beforeEach(() => {
  outcomes = [];
  outcomeFails = false;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url.includes('/assistant/proposal-outcome')) {
      outcomes.push(JSON.parse(String(init?.body)));
      return outcomeFails
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) } as Response);
    }
    const body = url.includes('/assistant/task-draft') ? { draft: DRAFT } : { id: 42 };
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    } as Response);
  });
});

afterEach(() => vi.unstubAllGlobals());

async function proposed() {
  const hook = renderHook(() => useTaskDraft());
  await act(async () => hook.result.current.propose('直す'));
  return hook;
}

describe('proposal outcome', () => {
  it('reports adoption with the created task id after filing', async () => {
    const { result } = await proposed();
    await act(async () => result.current.file());
    expect(outcomes).toEqual([{ proposalId: 9, outcome: 'adopted', taskIds: [42] }]);
    expect(result.current.filedTaskId).toBe(42);
  });

  it('reports a decline when the open card is discarded', async () => {
    const { result } = await proposed();
    act(() => result.current.reset());
    expect(outcomes).toEqual([{ proposalId: 9, outcome: 'declined' }]);
  });

  it('does not count the clearing after a successful create as a decline', async () => {
    const { result } = await proposed();
    await act(async () => result.current.file());
    act(() => result.current.reset());
    expect(outcomes.map((o) => o.outcome)).toEqual(['adopted']);
  });

  it('reports a decline only once', async () => {
    const { result } = await proposed();
    act(() => result.current.reset());
    act(() => result.current.reset());
    expect(outcomes).toHaveLength(1);
  });

  it('a new draft replacing an open one is not a decline', async () => {
    const { result } = await proposed();
    await act(async () => result.current.propose('別の依頼'));
    expect(outcomes).toHaveLength(0);
  });

  it('a draft without a proposal id reports nothing', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ draft: { ...DRAFT, proposalId: undefined }, id: 1 }),
      } as Response),
    );
    const { result } = await proposed();
    act(() => result.current.reset());
    expect(outcomes).toHaveLength(0);
  });

  it('a discard during a create that then fails is reported as a decline', async () => {
    const { result } = await proposed();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url.includes('/assistant/task-create')
        ? new Promise<Response>((_, reject) => setTimeout(() => reject(new Error('down')), 10))
        : real(url, init),
    );
    await act(async () => {
      const filing = result.current.file();
      result.current.reset();
      await filing;
    });
    expect(outcomes).toEqual([{ proposalId: 9, outcome: 'declined' }]);
  });

  it('a failed report does not fail the filing or the discard', async () => {
    outcomeFails = true;
    const { result } = await proposed();
    await act(async () => result.current.file());
    expect(result.current.filedTaskId).toBe(42);
    expect(result.current.error).toBe(false);
  });

  it('a create that finishes after a newer draft arrived is booked under its own proposal', async () => {
    const { result } = await proposed();
    let finishCreate!: () => void;
    let proposals = 0;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (url.includes('/assistant/proposal-outcome')) {
        outcomes.push(JSON.parse(String(init?.body)));
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
        } as Response);
      }
      if (url.includes('/assistant/task-draft')) {
        proposals++;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ draft: { ...DRAFT, proposalId: 10 } }),
        } as Response);
      }
      return new Promise<Response>((resolve) => {
        finishCreate = () =>
          resolve({ ok: true, status: 200, json: () => Promise.resolve({ id: 42 }) } as Response);
      });
    });
    let filing!: Promise<void>;
    await act(async () => {
      filing = result.current.file();
    });
    act(() => result.current.reset());
    await act(async () => result.current.propose('次の依頼'));
    expect(proposals).toBe(1);
    await act(async () => {
      finishCreate();
      await filing;
    });
    expect(outcomes).toEqual([{ proposalId: 9, outcome: 'adopted', taskIds: [42] }]);
    // The newer draft is still open and is declined on its own discard.
    act(() => result.current.reset());
    expect(outcomes[1]).toEqual({ proposalId: 10, outcome: 'declined' });
  });
});
