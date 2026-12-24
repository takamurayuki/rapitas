/**
 * WorkflowQuestionContent.screen-result.test
 *
 * Production entry of the result check (#1978): the Q&A tab's question content (its
 * `renderIntake` branch) must show the result check for a `json:screen-result` question, post the
 * answer to answer-question with no confirm dialog, and send a one-question ordinary
 * `json:options` question on a single press.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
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
const confirmMock = vi.fn();
vi.mock('../../ui/dialog/ConfirmDialogProvider', () => ({ useConfirmDialog: () => confirmMock }));

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64');

function resultQuestion(round = 1, blockRound = round): string {
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: `screen-result-r${round}`,
        summary: '出来上がりの画面を確かめてください',
        options: [
          { key: 'ok', label: 'このとおりでよい', consequence: 'c', requiresOperatorAction: true },
          { key: 'fix', label: '直してほしい', consequence: 'c', requiresOperatorAction: true },
        ],
        freeTextRequired: false,
      },
    ],
  };
  const view = {
    round: blockRound,
    htmlBase64: b64('<p>選んだ案</p>'),
    imageUrl: `/workflow/tasks/1978/screen-result/result?round=${blockRound}`,
    darkImageUrl: null,
  };
  return `# 出来上がりの確認\n\n本文の説明\n\n\`\`\`json:options\n${JSON.stringify(options)}\n\`\`\`\n\n\`\`\`json:screen-result\n${JSON.stringify(view)}\n\`\`\`\n`;
}

function oneQuestion(): string {
  const options = {
    questions: [
      {
        id: 'Q1',
        summary: '方針は',
        options: [
          { key: 'A', label: '速度', consequence: 'c' },
          { key: 'B', label: '品質', consequence: 'c' },
        ],
        freeTextRequired: false,
      },
    ],
  };
  return `# 質問\n\n\`\`\`json:options\n${JSON.stringify(options)}\n\`\`\`\n`;
}

const setAdvanceError = vi.fn();
function renderContent(intakeContent: string) {
  return render(
    <WorkflowQuestionContent
      taskId={1978}
      liveQuestion={null}
      intakeContent={intakeContent}
      applyResolvedQuestionStatus={vi.fn()}
      refetch={vi.fn()}
      setAdvanceError={setAdvanceError}
    />,
  );
}
const ready = () => act(async () => {});
const fetchMock = vi.fn();
const bodyOf = (i = 0) => JSON.parse(fetchMock.mock.calls[i][1].body as string);

describe('WorkflowQuestionContent result check wiring', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    confirmMock.mockReset();
    setAdvanceError.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ toStatus: 'verify_done' }) });
    vi.stubGlobal('fetch', fetchMock);
  });

  it('WorkflowQuestionContent renders result check for screen-result block', async () => {
    renderContent(resultQuestion());
    await ready();
    expect(screen.getByTestId('screen-mock-result-check')).toBeInTheDocument();
    expect(screen.getByAltText('imageAlt')).toHaveAttribute(
      'src',
      'http://api.test/workflow/tasks/1978/screen-result/result?round=1',
    );
    // Not the generic flow: the reason field is there from the start, and no base64 is printed.
    expect(screen.getByLabelText('reasonLabel')).toBeInTheDocument();
    expect(screen.getByTestId('screen-result-body')).toHaveTextContent('本文の説明');
    expect(screen.queryByText(/htmlBase64/)).not.toBeInTheDocument();
  });

  it('opens on the finished screen and switches to the chosen mock', async () => {
    renderContent(resultQuestion());
    await ready();
    const image = screen.getByAltText('imageAlt');
    expect(image).toBeVisible();
    expect(screen.queryByTitle('mockTitle')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'tabMock' }));
    expect(screen.getByTitle('mockTitle')).toBeVisible();
    expect(image).not.toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: 'tabResult' }));
    expect(image).toBeVisible();
  });

  it('WorkflowQuestionContent posts ok selection from result check', async () => {
    // Entry: the rendered WorkflowQuestionContent (renderIntake) -> its answer submission
    // (submitAnswer = handleAnswerIntakeQuestion) -> POST answer-question. No part is called directly.
    renderContent(resultQuestion(3));
    await ready();
    fireEvent.load(screen.getByAltText('imageAlt'));
    fireEvent.click(screen.getByRole('button', { name: 'ok' }));
    fireEvent.click(screen.getByRole('button', { name: 'ok' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api.test/workflow/tasks/1978/answer-question');
    expect(init.headers['X-Rapitas-Source']).toBe('ui');
    expect(bodyOf()).toEqual({
      answer: 'ok',
      selections: [{ questionId: 'screen-result-r3', selectedKey: 'ok' }],
    });
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('posts the typed reason as the answer body for fix', async () => {
    renderContent(resultQuestion());
    await ready();
    fireEvent.change(screen.getByLabelText('reasonLabel'), { target: { value: ' 色を直す ' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf()).toEqual({
      answer: '色を直す',
      selections: [{ questionId: 'screen-result-r1', selectedKey: 'fix' }],
    });
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('shows the failure, keeps the text and allows a resend', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: '回が古い' }) });
    renderContent(resultQuestion());
    await ready();
    const box = screen.getByLabelText('reasonLabel') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '直す点' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('回が古い'));
    expect(box.value).toBe('直す点');
    expect(setAdvanceError).toHaveBeenCalledWith('回が古い');
    // NOTE: The alert can be in the DOM before the effect that unlocks a resend has run; a click
    // in that gap is ignored (failed on CI, 1 call instead of 2). Flush effects first.
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('does not fall back to the generic flow when the block is unreadable', async () => {
    renderContent(resultQuestion(2, 1));
    await ready();
    expect(screen.getByRole('alert')).toHaveTextContent('blocked.round_mismatch');
    expect(screen.queryByText('intakeQuestionFlow.submitAll')).not.toBeInTheDocument();
  });

  it('WorkflowQuestionContent single option question posts without confirm', async () => {
    renderContent(oneQuestion());
    await ready();
    fireEvent.click(screen.getByText('品質'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf().selections).toEqual([{ questionId: 'Q1', selectedKey: 'B' }]);
    expect(confirmMock).not.toHaveBeenCalled();
  });
});

describe('WorkflowQuestionContent result check without a mock (#2056)', () => {
  it('renders a no-mock result check', async () => {
    const md = resultQuestion().replace(
      /```json:screen-result\n[\s\S]*?\n```/,
      '```json:screen-result\n' +
        JSON.stringify({ round: 1, htmlBase64: null, imageUrl: null, darkImageUrl: null }) +
        '\n```',
    );
    renderContent(md);
    await ready();
    expect(screen.getByTestId('screen-mock-result-check')).toBeInTheDocument();
    expect(screen.getByText('imageMissing')).toBeInTheDocument();
    expect(screen.queryByText('mockTitle')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ok' })).toBeEnabled();
  });

  it('treats a failed image as no image without a mock', async () => {
    fetchMock.mockClear();
    const md = resultQuestion().replace(/"htmlBase64":"[^"]*"/, '"htmlBase64":null');
    renderContent(md);
    await ready();
    fireEvent.error(screen.getByAltText('imageAlt'));
    expect(screen.getByText('imageMissing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'ok' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf().selections).toEqual([{ questionId: 'screen-result-r1', selectedKey: 'ok' }]);
  });
});
