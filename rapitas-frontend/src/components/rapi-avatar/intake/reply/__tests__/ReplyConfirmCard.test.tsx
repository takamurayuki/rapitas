/**
 * ReplyConfirmCard.test (task 1604)
 *
 * "1588 の質問に A で答えて" from the chat: the card shows the preselected
 * option, sends nothing before the press, and on the press sends the answer
 * through the human route with the human header and `selections` as an array.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, configure } from '@testing-library/react';

// NOTE: under the self-verification load a single test here took 1.5-3.4 s
// (run 0a5eb001), past testing-library's 1 s default wait, and the file
// failed with no assertion wrong (task 1604, verify R8). The waits only wait
// longer; what they wait for is unchanged.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));

import { ReplyConfirmCard } from '../ReplyConfirmCard';

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}
let calls: Call[] = [];
let draft: unknown;
let answerStatus = 200;

const READY = {
  status: 'ready',
  taskId: 1588,
  title: '方式を決める',
  questions: [
    {
      id: 'Q1',
      summary: '方式',
      options: [
        { key: 'A', label: '方式A', consequence: '', warnings: [] },
        { key: 'B', label: '方式B', consequence: '', warnings: ['mutatesGate'] },
      ],
      recommended: 'A',
      recommendedReason: '計画どおり',
      freeTextRequired: false,
      selectedKey: 'A',
    },
  ],
};

beforeEach(() => {
  calls = [];
  draft = READY;
  answerStatus = 200;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (String(url).includes('/assistant/reply-draft')) {
      return { ok: true, status: 200, json: async () => ({ draft }) } as Response;
    }
    return {
      ok: answerStatus < 400,
      status: answerStatus,
      json: async () => ({}),
    } as Response;
  });
});
afterEach(() => vi.unstubAllGlobals());

const answers = () => calls.filter((c) => c.url.includes('/answer-question'));
const button = () => screen.getByText('rapiSupervisor.reply.confirm') as HTMLButtonElement;

describe('ReplyConfirmCard', () => {
  it('proposes from the sentence and sends nothing before the press', async () => {
    render(<ReplyConfirmCard handedOver="1588 の質問に A で答えて" />);
    await waitFor(() => expect(screen.getByText(/#1588/)).toBeTruthy());
    expect(calls[0].body).toMatchObject({ text: '1588 の質問に A で答えて' });
    expect(answers()).toHaveLength(0);
    expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true);
    // The warning an option carries is shown on the card.
    expect(document.querySelector('[data-warning="mutatesGate"]')).not.toBeNull();
  });

  it('on the press, sends once with the human header and selections as an array', async () => {
    render(<ReplyConfirmCard handedOver="1588 の質問に A で答えて" />);
    await waitFor(() => expect(button().disabled).toBe(false));
    const pressed = button();
    fireEvent.click(pressed);
    fireEvent.click(pressed);
    await waitFor(() => expect(answers()).toHaveLength(1));
    const sent = answers()[0];
    expect(sent.url).toContain('/workflow/tasks/1588/answer-question');
    expect(sent.headers['X-Rapitas-Source']).toBe('ui');
    expect(sent.body?.selections).toEqual([{ questionId: 'Q1', selectedKey: 'A' }]);
    expect(String(sent.body?.answer)).toContain('## Q1: 方式');
  });

  it('keeps the button disabled while a question has no answer', async () => {
    draft = {
      ...READY,
      questions: [{ ...READY.questions[0], selectedKey: null, note: 'keyMissing' }],
    };
    render(<ReplyConfirmCard handedOver="1588 の質問に C で答えて" />);
    await waitFor(() => expect(screen.getByText('rapiSupervisor.reply.keyMissing')).toBeTruthy());
    expect(button().disabled).toBe(true);
    fireEvent.click(screen.getAllByRole('radio')[1]);
    expect(button().disabled).toBe(false);
  });

  it('shows the HTTP status when the answer is refused', async () => {
    answerStatus = 409;
    render(<ReplyConfirmCard handedOver="1588 の質問に A で答えて" />);
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(screen.getByText('rapiSupervisor.reply.failed:409')).toBeTruthy());
  });

  it('asks which task when several wait, and re-proposes for the one picked', async () => {
    draft = {
      status: 'choose',
      candidates: [
        { id: 1588, title: 'a' },
        { id: 1589, title: 'b' },
      ],
    };
    render(<ReplyConfirmCard handedOver="推奨で答えて" />);
    await waitFor(() => expect(screen.getByText('#1589 b')).toBeTruthy());
    draft = READY;
    fireEvent.click(screen.getByText('#1589 b'));
    await waitFor(() => expect(calls.filter((c) => c.url.includes('reply-draft'))).toHaveLength(2));
    expect(calls[1].body).toMatchObject({ text: '推奨で答えて', recentTaskId: 1589 });
  });
});
