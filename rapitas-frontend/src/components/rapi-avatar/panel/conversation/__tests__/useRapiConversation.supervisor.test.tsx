/**
 * useRapiConversation.supervisor.test (task 1604)
 *
 * The web asks the router for the rule-only cards (status, reply, operate),
 * and a routed reply carries the task last named in the thread, so
 * "推奨で答えて" can find the question without a number.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, configure } from '@testing-library/react';

// NOTE: under the self-verification load a single test here took 1.5-3.4 s
// (run 0a5eb001), past testing-library's 1 s default wait, and the file
// failed with no assertion wrong (task 1604, verify R8). The waits only wait
// longer; what they wait for is unchanged.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });
import { recentTaskIdIn, useRapiConversation } from '../useRapiConversation';
import type { RapiMessage } from '../conversation-types';

let calls: Array<{ url: string; body: Record<string, unknown> }> = [];
let routeAnswer: Record<string, unknown> = { routed: true, intent: 'status', reason: 'r' };

beforeEach(() => {
  calls = [];
  routeAnswer = { routed: true, intent: 'status', reason: 'r' };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    const body = String(url).includes('/assistant/route')
      ? routeAnswer
      : { success: true, content: '1588 の質問が待っています' };
    return { ok: true, status: 200, json: async () => body } as Response;
  });
});
afterEach(() => vi.unstubAllGlobals());

const line = (text: string, role: RapiMessage['role'] = 'user'): RapiMessage => ({
  id: 1,
  clientId: 'c',
  role,
  text,
  inHistory: true,
});

describe('recentTaskIdIn', () => {
  it('is the last task number named, newest line first', () => {
    expect(recentTaskIdIn([line('1500 を見て'), line('1588 と 1590 の件', 'assistant')])).toBe(
      1590,
    );
  });

  it('reads full-width digits and ignores short numbers', () => {
    expect(recentTaskIdIn([line('＃１６００'), line('2 件だけ')])).toBe(1600);
  });

  it('is undefined when nothing was named', () => {
    expect(recentTaskIdIn([line('こんにちは')])).toBeUndefined();
    expect(recentTaskIdIn([])).toBeUndefined();
  });
});

describe('sending', () => {
  const setup = () =>
    renderHook(() => useRapiConversation({ hasOpenTask: false, greeting: 'hi', failedText: 'x' }));

  it('asks the router for the status, reply and operate cards', async () => {
    const { result } = setup();
    act(() => result.current.setText('いま何が動いている？'));
    await act(async () => {
      await result.current.send();
    });
    const route = calls.find((c) => c.url.includes('/assistant/route'));
    expect(route?.body.acceptsIntents).toEqual(['status', 'reply', 'operate', 'note', 'open']);
    expect(result.current.messages.some((m) => m.intent === 'status')).toBe(true);
  });

  it('a routed reply carries the task named earlier in the thread', async () => {
    const { result } = setup();
    routeAnswer = { routed: false };
    act(() => result.current.setText('待っている質問は'));
    await act(async () => {
      await result.current.send();
    });
    await waitFor(() =>
      expect(result.current.messages.some((m) => m.text.includes('1588'))).toBe(true),
    );
    routeAnswer = { routed: true, intent: 'reply', reason: 'r' };
    act(() => result.current.setText('推奨で答えて'));
    await act(async () => {
      await result.current.send();
    });
    const card = result.current.messages.find((m) => m.intent === 'reply');
    expect(card?.recentTaskId).toBe(1588);
  });
});
