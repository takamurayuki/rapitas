/**
 * WorkflowQuestionContent.screen-mock-i18n.test
 *
 * Translation path of the screen-mock chooser, exercised with the REAL next-intl
 * provider and the generated ja/en catalogs: a wrong namespace, a missing key or
 * a hard-coded key name fails here (a mocked useTranslations could not tell).
 * The answer texts sent to answer-question are checked the same way.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { WorkflowQuestionContent } from './WorkflowQuestionContent';
import { addComment } from '../screen-mock-comment-test-helpers';
import jaCatalog from '../../../../messages/ja.json';
import enCatalog from '../../../../messages/en.json';
import jaFragment from '../../../../messages/fragments/ja/16-workflow.json';
import enFragment from '../../../../messages/fragments/en/16-workflow.json';

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://api.test' }));
vi.mock('@/stores/execution-state-store', () => ({
  useExecutionStateStore: (sel: (s: { markQuestionAnswered: () => void }) => unknown) =>
    sel({ markQuestionAnswered: () => {} }),
}));
vi.mock('../../ui/dialog/ConfirmDialogProvider', () => ({ useConfirmDialog: () => vi.fn() }));

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64');
const question = (count = 3) => {
  const mocks = Array.from({ length: count }, (_, i) => ({
    id: `mock-${i + 1}`,
    summary: `狙い${i + 1}`,
    htmlBase64: b64(`<p>案${i + 1}</p>`),
  }));
  const options = {
    questions: [
      {
        id: 'screen-mock-r1',
        summary: 's',
        options: [{ key: 'mock-1', label: 'a', consequence: 'c' }],
      },
    ],
  };
  return `# t\n\n\`\`\`json:screen-mocks\n${JSON.stringify({ round: 1, mocks })}\n\`\`\`\n\n\`\`\`json:options\n${JSON.stringify(options)}\n\`\`\`\n`;
};

function renderLocalized(locale: 'ja' | 'en', content: string) {
  const messages = (locale === 'ja' ? jaCatalog : enCatalog) as Record<string, unknown>;
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={messages}
      // A missing key or namespace must fail the test instead of printing the key.
      onError={(e) => {
        throw e;
      }}
      getMessageFallback={({ namespace, key }) => {
        throw new Error(`missing message ${namespace}.${key}`);
      }}
    >
      <WorkflowQuestionContent
        taskId={1916}
        liveQuestion={null}
        intakeContent={content}
        applyResolvedQuestionStatus={vi.fn()}
        refetch={vi.fn()}
        setAdvanceError={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
}

const ready = () => act(async () => {});

describe('screen-mock chooser translations (real next-intl)', () => {
  it('shows the Japanese catalog text through the production component', async () => {
    const { container } = renderLocalized('ja', question());
    await ready();
    expect(screen.getByText('案2')).toBeTruthy();
    expect(screen.getByTestId('screen-mock-viewer-select').textContent).toBe('この案を選ぶ');
    expect(container.querySelector('iframe')?.getAttribute('title')).toBe('案1のモック');
    expect(screen.getByTestId('screen-mock-viewer-reject').textContent).toBe(
      '理由を送って作り直す',
    );
  });

  it('shows the English catalog text through the production component', async () => {
    renderLocalized('en', question());
    await ready();
    expect(screen.getByText('Option 3')).toBeTruthy();
    expect(screen.getByTestId('screen-mock-viewer-select').textContent).toBe('Choose this option');
    expect(screen.getByTestId('screen-mock-viewer-reject').textContent).toBe(
      'Send the reason and regenerate',
    );
  });

  it.each([
    ['ja', '作り直すには、直したい点を入力してください'],
    ['en', 'Enter what you want changed to regenerate'],
  ] as const)('shows why redo is disabled from the %s catalog', async (locale, text) => {
    renderLocalized(locale, question());
    await ready();
    const hint = screen.getByText(text);
    const button = screen.getByTestId('screen-mock-viewer-reject') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(hint.id).toBeTruthy();
    expect(button.getAttribute('aria-describedby')).toBe(hint.id);
  });

  it.each(['ja', 'en'] as const)('shows the blocked message from the %s catalog', (locale) => {
    renderLocalized(locale, question(2));
    const catalog = locale === 'ja' ? jaFragment : enFragment;
    const alert = screen.getByRole('alert').textContent ?? '';
    expect(alert).toContain(catalog.workflow.screenMock.blockedTitle);
    expect(alert).toContain(catalog.workflow.screenMock.blocked.count);
  });

  it('ja and en fragments define the same screenMock keys', () => {
    const keys = (o: unknown, p = ''): string[] =>
      Object.entries(o as Record<string, unknown>).flatMap(([k, v]) =>
        v && typeof v === 'object' ? keys(v, `${p}${k}.`) : [`${p}${k}`],
      );
    const ja = keys(jaFragment.workflow.screenMock).sort();
    expect(ja.length).toBeGreaterThan(10);
    expect(keys(enFragment.workflow.screenMock).sort()).toEqual(ja);
    // The generated catalogs the app actually loads carry the same keys.
    expect(
      keys((jaCatalog as { workflow: { screenMock: unknown } }).workflow.screenMock).sort(),
    ).toEqual(ja);
    expect(
      keys((enCatalog as { workflow: { screenMock: unknown } }).workflow.screenMock).sort(),
    ).toEqual(ja);
  });
});

describe('screen-mock chooser answers (real next-intl)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ toStatus: 'research_done' }) });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  // The comments fence is what turns the question into the check of one re-drawn mock.
  const singleQuestion = () =>
    `${question(1)}\n\`\`\`json:screen-mock-comments\n{"comments":[]}\n\`\`\`\n`;

  // The answer text is never shown on screen; only the request body carries it.
  // selectedKey tells which branch of the chooser's select / back built that answer.
  async function sentAnswer(): Promise<{ answer: string; selectedKey: string }> {
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Settle the response handlers first, so that a late second send is counted too.
    await ready();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://api.test/workflow/tasks/1916/answer-question');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body) as {
      answer: string;
      selections: { selectedKey: string }[];
    };
    return { answer: body.answer, selectedKey: body.selections[0].selectedKey };
  }

  it.each([
    ['ja', 'mock-1: 狙い1'],
    ['en', 'mock-1: 狙い1'],
  ] as const)('sends the chosen-mock answer from the %s catalog', async (locale, answer) => {
    // Entry: WorkflowQuestionContent renderIntake -> ScreenMockChooser select (three mocks).
    renderLocalized(locale, question());
    await ready();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
    expect(await sentAnswer()).toEqual({ answer, selectedKey: 'mock-1' });
  });

  it.each([
    ['ja', 'この案で進む'],
    ['en', 'Go with this one'],
  ] as const)(
    'sends the proceed answer of a single mock from the %s catalog',
    async (locale, answer) => {
      // Entry: WorkflowQuestionContent renderIntake -> ScreenMockChooser select (single mock).
      renderLocalized(locale, singleQuestion());
      await ready();
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      expect(await sentAnswer()).toEqual({ answer, selectedKey: 'proceed' });
    },
  );

  it.each([
    ['ja', 'コメントを送って、この1枚を作り直す'],
    ['en', 'Send the comments and redraw this one'],
  ] as const)(
    'sends the comment answer of a single mock from the %s catalog',
    async (locale, answer) => {
      // Entry: WorkflowQuestionContent renderIntake -> ScreenMockChooser select (single mock).
      renderLocalized(locale, singleQuestion());
      await ready();
      await addComment('ここを直す');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      expect(await sentAnswer()).toEqual({ answer, selectedKey: 'send-comments' });
    },
  );

  it.each([
    ['ja', '3案に戻る'],
    ['en', 'Back to the three'],
  ] as const)('sends the back-to-three answer from the %s catalog', async (locale, answer) => {
    // Entry: WorkflowQuestionContent renderIntake -> ScreenMockChooser back (single mock).
    renderLocalized(locale, singleQuestion());
    await ready();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
    expect(await sentAnswer()).toEqual({ answer, selectedKey: 'back-to-three' });
  });
});
