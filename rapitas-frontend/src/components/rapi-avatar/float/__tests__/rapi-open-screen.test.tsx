/**
 * rapi-open-screen.test (task 2272)
 *
 * A sentence routed to `open` moves the main window: through NAVIGATE_EVENT
 * from her own window on the desktop, in place in a browser. Driven from the
 * send, so the route answer's `open` has to reach the card. The shipped
 * Japanese messages are used, so a missing key fails here.
 */
import { StrictMode, useEffect, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, configure, cleanup } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import ja from '../../../../../messages/ja.json';

// Cards are loaded on demand; under the self-verification load that takes seconds.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

const emitted: Array<{ target: string; event: string; payload: unknown }> = [];
vi.mock('../tauri-bus', () => ({
  invokeQuietly: () => {},
  sendToWindow: (target: string, event: string, payload?: unknown) => {
    emitted.push({ target, event, payload });
  },
  onTauriEvent: () => () => {},
}));

const push = vi.fn();
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push }),
}));

import { RapiThread } from '../../panel/conversation/RapiThread';
import {
  useRapiConversation,
  type RapiConversation,
} from '../../panel/conversation/useRapiConversation';
import { RapiEnvironmentProvider } from '../rapi-environment';
import { NAVIGATE_EVENT } from '../rapi-float-protocol';

let routeAnswer: Record<string, unknown> = {};

beforeEach(() => {
  emitted.length = 0;
  push.mockClear();
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => routeAnswer,
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const opened = (open: unknown) => ({ routed: true, intent: 'open', reason: 'r', open });
const goal = { screen: 'goal', path: '/goals/detail?id=3', name: '応用情報' };
const calendar = { screen: 'calendar', path: '/calendar' };
const calendarLine = '本体の画面をカレンダーの画面へ移しました';

let talk: RapiConversation;

const keep = (value: RapiConversation) => {
  talk = value;
};

function Talk({ shown }: { shown: boolean }) {
  const conversation = useRapiConversation({ hasOpenTask: false, greeting: 'hi', failedText: 'x' });
  useEffect(() => keep(conversation));
  return shown ? (
    <RapiThread
      messages={conversation.messages}
      sending={conversation.sending}
      rethinkAsPlan={() => {}}
    />
  ) : null;
}

function tree(floating: boolean, shown = true) {
  const wrap = (children: ReactNode) =>
    floating ? (
      <RapiEnvironmentProvider
        value={{ floating: true, pathname: '/', panelParam: null, dark: false }}
      >
        {children}
      </RapiEnvironmentProvider>
    ) : (
      children
    );
  return (
    <StrictMode>
      <NextIntlClientProvider locale="ja" messages={ja}>
        {wrap(<Talk shown={shown} />)}
      </NextIntlClientProvider>
    </StrictMode>
  );
}

async function say(sentence: string) {
  act(() => talk.setText(sentence));
  await act(async () => {
    await talk.send();
  });
}

describe('opening a screen', () => {
  it.each([
    [goal, '本体の画面を応用情報の詳しい画面へ移しました'],
    [calendar, calendarLine],
  ])('デスクトップは本体へ送る (%o)', async (open, line) => {
    routeAnswer = opened(open);
    render(tree(true));
    await say('開いて');
    expect(await screen.findByText('開きました')).toBeInTheDocument();
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(emitted).toEqual([{ target: 'main', event: NAVIGATE_EVENT, payload: open.path }]);
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByText('計画として考える')).not.toBeInTheDocument();
  });

  it.each([{ screen: 'task', path: '/tasks/2262?showHeader=true', name: '直す' }, calendar])(
    'ブラウザは同じ画面で移る (%o)',
    async (open) => {
      routeAnswer = opened(open);
      render(tree(false));
      await say('開いて');
      expect(await screen.findByText('開きました')).toBeInTheDocument();
      expect(push.mock.calls).toEqual([[open.path]]);
      expect(emitted).toEqual([]);
    },
  );

  it.each([
    [{ screen: 'notes', path: '/notes' }, '本体の画面をノートの画面へ移しました'],
    [{ screen: 'goals', path: '/goals' }, '本体の画面をゴールの一覧へ移しました'],
    [calendar, calendarLine],
    [{ screen: 'knowledge', path: '/knowledge' }, '本体の画面を知識の画面へ移しました'],
    [{ screen: 'concerns', path: '/concerns' }, '本体の画面を懸念の画面へ移しました'],
    [{ screen: 'ideas', path: '/ideas' }, '本体の画面をアイデアの画面へ移しました'],
  ])('番号なしの画面は行き先を言う (%o)', async (open, line) => {
    routeAnswer = opened(open);
    render(tree(false));
    await say('開いて');
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(push.mock.calls).toEqual([[open.path]]);
  });

  it.each([goal, calendar])('同じ行は一度だけ移動する (%o)', async (open) => {
    routeAnswer = opened(open);
    const view = render(tree(false));
    await say('開いて');
    await screen.findByText('開きました');
    view.rerender(tree(false, false));
    view.rerender(tree(false));
    await screen.findByText('開きました');
    expect(push).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    undefined,
    { screen: 'goal', path: '//evil.example' },
    { screen: 'goal', path: '/goals/detail?id=0' },
    { screen: 'task', path: '/tasks/1' },
    { screen: 'notes', path: '/notes/../settings' },
    { screen: 'constructor', path: '/notes' },
  ])('見つからない結果では移動しない (%o)', async (open) => {
    for (const floating of [true, false]) {
      routeAnswer = opened(open);
      render(tree(floating));
      await say('それを開いて');
      expect(await screen.findByText('見つかりません')).toBeInTheDocument();
      expect(screen.getByText('その番号の画面は開けませんでした')).toBeInTheDocument();
      expect(screen.queryByText('開きました')).not.toBeInTheDocument();
      cleanup();
    }
    expect(push).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });
});
