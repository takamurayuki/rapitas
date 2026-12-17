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
import { addComment } from '../screen-mock-comment-test-helpers';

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

describe('WorkflowQuestionContent.renderIntake screen-mock wiring', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ toStatus: 'research_done' }) });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('renders each mock, one at a time, for a screen-mock question via WorkflowQuestionContent', () => {
    const { container } = renderContent(mockQuestion());
    for (const n of [1, 2, 3]) {
      fireEvent.click(screen.getByTestId(`screen-mock-viewer-tab-mock-${n}`));
      const frames = container.querySelectorAll('iframe');
      expect(frames).toHaveLength(1);
      // Scripts only, never the page's origin.
      expect(frames[0].getAttribute('sandbox')).toBe('allow-scripts');
      expect(frames[0].getAttribute('srcdoc')).toContain(`<p>案${n}</p>`);
    }
  });

  it('strips the screen-mocks block from the body', () => {
    // Entry: renderIntake's branch decision and block removal, via the rendered component.
    const { container } = renderContent(mockQuestion());
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    const body = screen.getByTestId('screen-mock-body').textContent ?? '';
    expect(body).toContain('本文の説明');
    expect(document.body.textContent).not.toContain(b64('<p>案1</p>'));
    expect(document.body.textContent).not.toContain('htmlBase64');
  });

  it('posts the chosen mock as a selection to answer-question', async () => {
    renderContent(mockQuestion(2));
    await ready();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-3'));
    fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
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
    fireEvent.change(screen.getByTestId('screen-mock-viewer-reason'), {
      target: { value: ' 違う ' },
    });
    fireEvent.click(screen.getByTestId('screen-mock-viewer-reject'));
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
    expect(screen.queryByTestId('screen-mock-viewer-select')).toBeNull();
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
      expect(screen.queryByTestId('screen-mock-viewer-select')).toBeNull();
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
      expect(screen.queryByTestId('screen-mock-viewer-select')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('posts the comments as their own item, and nothing extra without them', async () => {
    renderContent(mockQuestion(2));
    await ready();
    await addComment('ここを直す');
    fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.selections).toEqual([{ questionId: 'screen-mock-r2', selectedKey: 'mock-1' }]);
    expect(sent.comments).toHaveLength(1);
    expect(sent.comments[0].text).toBe('ここを直す');
    expect(sent.comments[0].target.elements[0].tag).toBe('div');
    // The answer text is never where the comments live.
    expect(sent.answer).not.toContain('ここを直す');
  });

  it('shows the check of one re-drawn mock and answers it', async () => {
    const prior = {
      comments: [
        {
          text: '前の指摘',
          target: {
            rect: { x: 1, y: 2, w: 3, h: 4 },
            doc: { w: 10, h: 20 },
            partial: false,
            more: 0,
            elements: [{ path: [0], tag: 'div', text: 't', outer: '<div>' }],
          },
        },
      ],
    };
    const md =
      mockQuestion(3, [{ id: 'mock-1', summary: '作り直し', htmlBase64: b64('<p>一枚</p>') }]) +
      `\n\`\`\`json:screen-mock-comments\n${JSON.stringify(prior)}\n\`\`\`\n`;
    const { container } = renderContent(md);
    await ready();
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    expect(screen.getByTestId('screen-mock-prior-comments').textContent).toContain('前の指摘');
    expect(document.body.textContent).not.toContain('"comments"');
    fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      answer: 'singleAnswerProceed',
      selections: [{ questionId: 'screen-mock-r3', selectedKey: 'proceed' }],
    });
  });
});
