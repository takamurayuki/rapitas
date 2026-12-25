/**
 * delegation-skip-reasons.test
 *
 * Renders the whole supervision page with real messages and only `fetch`
 * replaced, so the skip-reason section is checked through its production entry.
 * The new component and hook are deliberately not imported here: the path under
 * test is page -> DelegationSkipReasons -> useDelegationSkipReasons.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import ja from '../../../../../messages/ja.json';
import en from '../../../../../messages/en.json';
import AgentSupervisionPage from '../page';

const CODES = [
  'kind_disabled',
  'kind_not_delegable',
  'cause_not_allowed',
  'unparseable',
  'no_recommendation',
  'flagged_option',
  'needs_human',
  'no_question',
  'no_shadow',
  'stale_shadow',
  'truncated',
  'shadow_escalated',
  'shadow_incomplete',
  'excluded',
  'theme_paused',
  'stopping',
  'revision_route',
  'criteria_changed',
  'no_activation',
  'schema',
  'protected_path',
  'new_dependency',
  'review_override',
  'irreversible',
  'undecided',
];

const EMPTY = '直近7日に答えなかった質問はありません';
const FAILED = '読み込めませんでした';

const ACCEPTANCE = {
  success: true,
  met: false,
  streakCount: 3,
  streakStartAt: null,
  hoursSinceLastIntervention: 5,
  observedGapMinutes: 0,
  reasonCodes: ['snapshot_stale'],
  blockingTaskIds: [],
  evalSetVersion: null,
  denominators: {},
  snapshotAt: null,
  snapshotAgeMinutes: null,
  heartbeatCount: 0,
  lastHeartbeatAt: null,
  heartbeatAgeSeconds: null,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const skips = (value: unknown) => json({ success: true, skippedByReason: value });

/** Replaces fetch, routing by URL, and renders the page. */
function renderPage(
  delegation: () => Promise<Response>,
  acceptance: () => Promise<Response> = async () => json(ACCEPTANCE),
) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) =>
      String(input).endsWith('/supervision/delegation') ? delegation() : acceptance(),
    ),
  );
  render(
    <NextIntlClientProvider locale="ja" messages={ja}>
      <AgentSupervisionPage />
    </NextIntlClientProvider>,
  );
}

const section = () => screen.getByTestId('delegation-skip-reasons');
const flush = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const rowTexts = () =>
  within(section())
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.textContent ?? '');

/** Renders with one delegation response and waits for both requests to settle. */
async function renderSettled(delegation: () => Promise<Response>) {
  vi.useFakeTimers();
  renderPage(delegation);
  await flush();
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('delegation skip reasons', () => {
  it('shows one row per skip reason with both descriptions', async () => {
    await renderSettled(async () => skips({ no_recommendation: 1, kind_not_delegable: 2 }));
    expect(within(section()).getByRole('table', { name: '理由ごとの件数' })).toBeTruthy();
    expect(rowTexts()).toEqual([
      '委任できない種類の質問 kind_not_delegableA kind of question that cannot be delegated2',
      '推奨の選択肢が無い no_recommendationThere is no recommended option1',
    ]);
  });

  it('shows the empty message when there are no skips', async () => {
    await renderSettled(async () => skips({}));
    expect(within(section()).getByText(EMPTY)).toBeTruthy();
    expect(within(section()).queryByRole('table')).toBeNull();
  });

  it('shows only this section as failed on an HTTP error', async () => {
    await renderSettled(async () => json({ success: false }, 500));
    expect(within(section()).getByRole('alert').textContent).toBe(FAILED);
    expect(screen.getByTestId('supervision-reasons')).toBeTruthy();
    expect(screen.getByTestId('supervision-verdict').textContent).toBe('未達');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('treats a null skippedByReason as a load failure', async () => {
    await renderSettled(async () => skips(null));
    expect(within(section()).getByRole('alert').textContent).toBe(FAILED);
    expect(within(section()).queryByText(EMPTY)).toBeNull();
  });

  it.each([
    ['an array', skips.bind(null, [1])],
    ['a non-numeric count', skips.bind(null, { schema: '2' })],
    ['a missing field', () => json({ success: true })],
    ['success false', () => json({ success: false, skippedByReason: {} })],
  ])('treats a malformed skippedByReason as a load failure: %s', async (_name, response) => {
    await renderSettled(async () => response());
    expect(within(section()).getByRole('alert').textContent).toBe(FAILED);
    expect(within(section()).queryByText(EMPTY)).toBeNull();
  });

  it('treats a network rejection as a load failure', async () => {
    await renderSettled(() => Promise.reject(new Error('offline')));
    expect(within(section()).getByRole('alert').textContent).toBe(FAILED);
  });

  it('shows a placeholder, not the empty message, while loading', async () => {
    await renderSettled(() => new Promise<Response>(() => {}));
    expect(within(section()).getByTestId('delegation-skip-loading')).toBeTruthy();
    expect(within(section()).queryByText(EMPTY)).toBeNull();
    expect(within(section()).queryByRole('table')).toBeNull();
    expect(within(section()).queryByRole('alert')).toBeNull();
  });

  it('keeps the section when acceptance status fails', async () => {
    vi.useFakeTimers();
    renderPage(
      async () => skips({ schema: 1 }),
      async () => json({ success: false }, 500),
    );
    await flush();
    expect(rowTexts()).toHaveLength(1);
  });

  it('shows an unknown code as is', async () => {
    await renderSettled(async () => skips({ brand_new_code: 4 }));
    expect(rowTexts()).toEqual(['brand_new_code4']);
  });

  it('sorts ties by code', async () => {
    await renderSettled(async () => skips({ undecided: 1, excluded: 1, schema: 3 }));
    const codes = Array.from(section().querySelectorAll('code')).map((c) => c.textContent);
    expect(codes).toEqual(['schema', 'excluded', 'undecided']);
  });

  it('drops the old table when a later refresh fails', async () => {
    const delegation = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(skips({ schema: 1 }))
      .mockResolvedValue(json({ success: false }, 500));
    await renderSettled(delegation);
    expect(rowTexts()).toHaveLength(1);
    await flush(60_000);
    expect(within(section()).queryByRole('table')).toBeNull();
    expect(within(section()).getByRole('alert').textContent).toBe(FAILED);
  });

  it('ignores a response older than the applied one', async () => {
    let resolveFirst: (res: Response) => void = () => {};
    const delegation = vi
      .fn<() => Promise<Response>>()
      .mockReturnValueOnce(new Promise<Response>((resolve) => (resolveFirst = resolve)))
      .mockResolvedValue(skips({ schema: 2 }));
    await renderSettled(delegation);
    await flush(60_000);
    await act(async () => resolveFirst(skips({})));
    await flush();
    expect(rowTexts()).toHaveLength(1);
    expect(within(section()).queryByText(EMPTY)).toBeNull();
  });

  it('has ja and en texts for every reason code', () => {
    for (const messages of [ja, en]) {
      const texts = messages.agents.supervision.skipReasons;
      for (const key of ['codes', 'english'] as const) {
        expect(Object.keys(texts[key]).sort()).toEqual([...CODES].sort());
        expect(Object.values(texts[key]).every((value) => value.length > 0)).toBe(true);
      }
    }
  });
});
