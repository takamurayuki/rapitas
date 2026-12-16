/**
 * WorkflowQuestionContent.screen-mock.test
 *
 * Production entry of the screen-mock chooser: the Q&A tab's question content
 * (its `renderIntake` branch, reached through the rendered component) must show three mocks for a screen-mock question, post the answer to
 * answer-question, and leave ordinary questions as they were.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { WorkflowQuestionContent } from './WorkflowQuestionContent';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));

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

function mockQuestion(round = 1, mocks?: unknown[]): string {
  const list =
    mocks ??
    [1, 2, 3].map((n) => ({
      id: `mock-${n}`,
      summary: `狙い${n}`,
      htmlBase64: b64(`<p>案${n}</p>`),
    }));
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: `screen-mock-r${round}`,
        summary: '画面のモックを選んでください',
        options: [{ key: 'mock-1', label: '案1', consequence: 'c', requiresOperatorAction: true }],
        freeTextRequired: false,
      },
    ],
  };
  return `# 画面モックの選択\n\n本文の説明\n\n\`\`\`json:screen-mocks\n${JSON.stringify({ round, mocks: list })}\n\`\`\`\n\n\`\`\`json:options\n${JSON.stringify(options)}\n\`\`\`\n`;
}

function renderContent(intakeContent: string) {
  return render(
    <WorkflowQuestionContent
      taskId={1916}
      liveQuestion={null}
      intakeContent={intakeContent}
      applyResolvedQuestionStatus={vi.fn()}
      refetch={vi.fn()}
      setAdvanceError={vi.fn()}
    />,
  );
}

const ready = () => act(async () => {});
// The chooser opens on one mock shown large; the three-up list is one "back" away.
const toList = () => fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));

describe('WorkflowQuestionContent.renderIntake screen-mock wiring', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ toStatus: 'research_done' }) });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('renders three mock iframes for a screen-mock question via WorkflowQuestionContent', () => {
    const { container } = renderContent(mockQuestion());
    // First view: the first mock alone, shown large.
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    toList();
    const frames = container.querySelectorAll('iframe');
    expect(frames).toHaveLength(3);
    expect(frames[0].getAttribute('sandbox')).toBe('');
    expect(frames[2].getAttribute('srcdoc')).toBe('<p>案3</p>');
    frames.forEach((f) => expect(f.getAttribute('sandbox')).toBe(''));
  });

  it('strips the screen-mocks block from the body', () => {
    // Entry: renderIntake's branch decision and block removal, via the rendered component.
    const { container } = renderContent(mockQuestion());
    toList();
    expect(container.querySelectorAll('iframe')).toHaveLength(3);
    const body = screen.getByTestId('screen-mock-body').textContent ?? '';
    expect(body).toContain('本文の説明');
    expect(document.body.textContent).not.toContain(b64('<p>案1</p>'));
    expect(document.body.textContent).not.toContain('htmlBase64');
  });

  it('posts the chosen mock as a selection to answer-question', async () => {
    renderContent(mockQuestion(2));
    await ready();
    toList();
    fireEvent.click(screen.getByTestId('screen-mock-choice-mock-3'));
    fireEvent.click(screen.getByTestId('screen-mock-submit'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api.test/workflow/tasks/1916/answer-question');
    expect(init.headers['X-Rapitas-Source']).toBe('ui');
    expect(JSON.parse(init.body).selections).toEqual([
      { questionId: 'screen-mock-r2', selectedKey: 'mock-3' },
    ]);
  });

  it('posts none with the reason alone as the answer', async () => {
    renderContent(mockQuestion());
    await ready();
    toList();
    fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
    fireEvent.change(screen.getByTestId('screen-mock-reason'), { target: { value: ' 違う ' } });
    fireEvent.click(screen.getByTestId('screen-mock-submit'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      answer: '違う',
      selections: [{ questionId: 'screen-mock-r1', selectedKey: 'none' }],
    });
  });

  it('blocks instead of falling back to the generic flow when only two mocks exist', () => {
    const two = [1, 2].map((n) => ({ id: `mock-${n}`, summary: 's', htmlBase64: b64('<p>x</p>') }));
    const { container } = renderContent(mockQuestion(1, two));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
    expect(screen.queryByTestId('structured-question-body')).toBeNull();
  });

  it('stops with an error when the screen-mocks fence is never closed', () => {
    const full = mockQuestion();
    const start = full.indexOf('```json:screen-mocks');
    const truncated = [
      full.slice(0, start) + '```json:screen-mocks\n',
      full.slice(0, start + 60),
      full.slice(0, full.indexOf('```', start + 25)),
    ];
    for (const md of truncated) {
      const { container, unmount } = renderContent(md);
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(container.querySelectorAll('iframe')).toHaveLength(0);
      expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
      expect(screen.queryByTestId('structured-question-body')).toBeNull();
      expect(document.body.textContent).not.toContain('htmlBase64');
      unmount();
    }
  });

  it('leaves ordinary questions unchanged', () => {
    const ordinary =
      '# 質問\n\n速度と品質のどちらを優先しますか\n\n```json:options\n' +
      JSON.stringify({
        questions: [
          {
            id: 'Q1',
            summary: '優先',
            options: [{ key: 'A', label: '速度', consequence: 'c' }],
            freeTextRequired: false,
          },
        ],
      }) +
      '\n```\n';
    const { container } = renderContent(ordinary);
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    expect(screen.queryByTestId('screen-mock-chooser')).toBeNull();
    // Entry: the existing renderIntake path (json:options -> StructuredQuestionFlow) still renders.
    expect(screen.getByTestId('structured-question-body').textContent).toContain(
      '速度と品質のどちらを優先しますか',
    );
    expect(screen.queryByTestId('screen-mock-body')).toBeNull();
  });

  it('stops with an error when a mock html has no element or text left', () => {
    // Entry: renderIntake -> parser (empty_html) -> ScreenMockChooser blocked state.
    for (const html of ['<!-- 生成失敗 -->', '<script>x</script>', '<html><body></body></html>']) {
      const mocks = [html, '<p>案2</p>', '<p>案3</p>'].map((h, i) => ({
        id: `mock-${i + 1}`,
        summary: 's',
        htmlBase64: b64(h),
      }));
      const { container, unmount } = renderContent(mockQuestion(1, mocks));
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(container.querySelectorAll('iframe')).toHaveLength(0);
      expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      unmount();
    }
  });
});
