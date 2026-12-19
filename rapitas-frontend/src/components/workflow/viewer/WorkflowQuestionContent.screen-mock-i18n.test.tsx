/**
 * WorkflowQuestionContent.screen-mock-i18n.test
 *
 * Translation path of the screen-mock chooser, exercised with the REAL next-intl
 * provider and the generated ja/en catalogs: a wrong namespace, a missing key or
 * a hard-coded key name fails here (a mocked useTranslations could not tell).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { WorkflowQuestionContent } from './WorkflowQuestionContent';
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
