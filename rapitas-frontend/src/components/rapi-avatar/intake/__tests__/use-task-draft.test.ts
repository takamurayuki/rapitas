/**
 * use-task-draft.test
 *
 * ラピ proposes; the user files. The property worth protecting is the gap
 * between those two: asking for a draft must never create anything, and what
 * is filed must be what the user approved rather than what was proposed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

import { useTaskDraft } from '../use-task-draft';
import type { TaskDraft } from '../task-draft-types';

const DRAFT: TaskDraft = {
  title: 'アバターを直す',
  description: 'rapitas のアバターを直す 2時間',
  estimatedHours: 2,
  themeId: 1,
  themeCandidates: [{ id: 1, name: 'rapitas' }],
  missing: [],
  reasons: { theme: { code: 'matchedThemeName', value: 'rapitas' } },
};

/** Every request the hook made, in order. */
let requests: { url: string; method: string; body: Record<string, unknown> | null }[] = [];

/** What the next `/tasks` POST should answer with. */
let fileResponse: { ok: boolean; body: unknown } = { ok: true, body: { id: 42 } };

/** What the next `/assistant/task-draft` POST should answer with. */
let draftResponse: { ok: boolean; body: unknown } = { ok: true, body: { draft: DRAFT } };

beforeEach(() => {
  requests = [];
  fileResponse = { ok: true, body: { id: 42 } };
  draftResponse = { ok: true, body: { draft: DRAFT } };
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    requests.push({
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const answer = url.includes('/assistant/task-draft') ? draftResponse : fileResponse;
    return Promise.resolve({
      ok: answer.ok,
      status: answer.ok ? 200 : 500,
      json: () => Promise.resolve(answer.body),
    } as Response);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The requests that would create something.
 *
 * ラピ files through its own surface, never the general task API — that route
 * is what checks the act against the capability registry.
 */
const writes = () =>
  requests.filter((r) => r.method === 'POST' && r.url.includes('/assistant/task-create'));

describe('asking for a draft', () => {
  it('creates nothing', async () => {
    const { result } = renderHook(() => useTaskDraft());
    await act(async () => {
      await result.current.propose('rapitas のアバターを直す 2時間');
    });
    expect(writes()).toEqual([]);
    expect(result.current.draft?.title).toBe('アバターを直す');
  });

  it('does not ask on empty text', async () => {
    const { result } = renderHook(() => useTaskDraft());
    await act(async () => {
      await result.current.propose('   ');
    });
    expect(requests).toEqual([]);
  });

  it('reports a failure instead of pretending it worked', async () => {
    draftResponse = { ok: false, body: {} };
    const { result } = renderHook(() => useTaskDraft());
    await act(async () => {
      await result.current.propose('なにか');
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.draft).toBeNull();
  });
});

describe('filing', () => {
  const withDraft = async () => {
    const hook = renderHook(() => useTaskDraft());
    await act(async () => {
      await hook.result.current.propose('rapitas のアバターを直す 2時間');
    });
    return hook;
  };

  it('sends what the user approved, not what was proposed', async () => {
    const { result } = await withDraft();
    act(() => result.current.edit({ title: '書き直したタイトル' }));
    await act(async () => {
      await result.current.file();
    });
    expect(writes()).toHaveLength(1);
    expect(writes()[0].body).toMatchObject({
      confirmed: true,
      task: { title: '書き直したタイトル', themeId: 1 },
    });
  });

  it('keeps the whole utterance as the description', async () => {
    const { result } = await withDraft();
    await act(async () => {
      await result.current.file();
    });
    expect((writes()[0].body?.task as Record<string, unknown>).description).toBe(
      'rapitas のアバターを直す 2時間',
    );
  });

  // The route refuses without this, so losing it would be a silent break.
  it('carries the confirmation with the request', async () => {
    const { result } = await withDraft();
    await act(async () => {
      await result.current.file();
    });
    expect(writes()[0].body?.confirmed).toBe(true);
  });

  it('reports the created task so the UI can link to it', async () => {
    const { result } = await withDraft();
    await act(async () => {
      await result.current.file();
    });
    await waitFor(() => expect(result.current.filedTaskId).toBe(42));
  });

  // The gate: a task always belongs to a theme, and ラピ will not pick one for
  // the user. Pressing file before they have is a no-op, not a guess.
  it('refuses while the theme is undecided', async () => {
    draftResponse = {
      ok: true,
      body: {
        draft: {
          ...DRAFT,
          themeId: undefined,
          missing: ['theme'],
          themeCandidates: [
            { id: 1, name: 'rapitas' },
            { id: 2, name: '健康' },
          ],
        },
      },
    };
    const { result } = await withDraft();
    expect(result.current.fileable).toBe(false);
    await act(async () => {
      await result.current.file();
    });
    expect(writes()).toEqual([]);
  });

  it('becomes fileable once the user picks the theme', async () => {
    draftResponse = {
      ok: true,
      body: { draft: { ...DRAFT, themeId: undefined, missing: ['theme'] } },
    };
    const { result } = await withDraft();
    act(() => result.current.edit({ themeId: 2 }));
    await waitFor(() => expect(result.current.fileable).toBe(true));
    await act(async () => {
      await result.current.file();
    });
    expect((writes()[0].body?.task as Record<string, unknown>).themeId).toBe(2);
  });

  it('refuses when the title has been emptied', async () => {
    const { result } = await withDraft();
    act(() => result.current.edit({ title: '  ' }));
    await waitFor(() => expect(result.current.fileable).toBe(false));
    await act(async () => {
      await result.current.file();
    });
    expect(writes()).toEqual([]);
  });
});

describe('starting over', () => {
  it('drops the draft', async () => {
    const { result } = renderHook(() => useTaskDraft());
    await act(async () => {
      await result.current.propose('rapitas のアバターを直す');
    });
    act(() => result.current.reset());
    expect(result.current.draft).toBeNull();
  });
});

// Task 1604: a supervisor-grade draft files the fixed criteria first, with
// the proposed prerequisites and priority, and only after file().
describe('a supervisor-grade draft', () => {
  const FIXED = ['テストの範囲の条件', '300行の分割の条件'];
  const SUPERVISOR: TaskDraft = {
    ...DRAFT,
    acceptanceCriteria: ['提案された条件'],
    supervisor: {
      purpose: '「〜を起票して」',
      background: ['#1600 …'],
      doItems: ['やる'],
      outOfScope: ['指定なし'],
      cautions: ['保護パス'],
      fixedCriteria: FIXED,
      similar: [],
      dependsOn: [{ id: 1600, title: '枠', reason: '依頼文で番号が挙がっている' }],
      priority: { value: 'high', reason: '至急' },
      description: '## 目的\n「〜を起票して」',
    },
  };

  it('is not filed by proposing, and files with priority, prerequisites and the fixed criteria', async () => {
    draftResponse = { ok: true, body: { draft: SUPERVISOR } };
    const { result } = renderHook(() => useTaskDraft());
    await act(async () => {
      await result.current.propose('1600 の続きを至急起票して');
    });
    expect(writes()).toEqual([]);
    // The person removes every editable criterion; the fixed ones still go.
    act(() => result.current.edit({ acceptanceCriteria: [] }));
    await act(async () => {
      await result.current.file();
    });
    expect(writes()).toHaveLength(1);
    const task = writes()[0].body?.task as Record<string, unknown>;
    expect(task.acceptanceCriteria).toEqual(FIXED);
    expect(task.dependsOn).toEqual([1600]);
    expect(task.priority).toBe('high');
    expect(task.draftKind).toBe('supervisor');
    expect(task.description).toBe('## 目的\n「〜を起票して」');
  });

  it('reports a refused dependency without losing the filed task', async () => {
    draftResponse = { ok: true, body: { draft: SUPERVISOR } };
    fileResponse = { ok: true, body: { id: 9, dependencyError: '循環になります' } };
    const { result } = renderHook(() => useTaskDraft());
    await act(async () => {
      await result.current.propose('1600 の続きを起票して');
    });
    await act(async () => {
      await result.current.file();
    });
    expect(result.current.filedTaskId).toBe(9);
    expect(result.current.dependencyError).toBe('循環になります');
  });
});

// Verify R5 (task 1604): two presses in the same frame must file one task.
describe('filing twice at once', () => {
  it('sends one create, whatever the button state was', async () => {
    const { result } = renderHook(() => useTaskDraft());
    await act(async () => {
      await result.current.propose('rapitas のアバターを直す 2時間');
    });
    await act(async () => {
      await Promise.all([result.current.file(), result.current.file()]);
    });
    expect(writes()).toHaveLength(1);
  });
});
