/**
 * ScreenMockResultCheck.diff.test
 *
 * The result check of a task whose diff has no screen file (#2311): the code diff replaces the
 * image, and 「このとおりでよい」 stays disabled until the diff has been shown.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ScreenMockResultCheck } from './ScreenMockResultCheck';
import { WorkflowQuestionContent } from './viewer/WorkflowQuestionContent';
import { classifyDiffLines } from './ScreenMockResultDiff';
import { parseScreenResult, type ScreenResultView } from './screen-mock-result-payload';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://api.test' }));
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('@/stores/execution-state-store', () => ({
  useExecutionStateStore: (sel: (s: { markQuestionAnswered: () => void }) => unknown) =>
    sel({ markQuestionAnswered: () => {} }),
}));
vi.mock('../ui/dialog/ConfirmDialogProvider', () => ({ useConfirmDialog: () => vi.fn() }));
vi.mock('./ScreenMockFrame', () => ({
  ScreenMockFrame: () => <div data-testid="mock-frame" />,
}));

// The same shape as the question the backend writes.
function question(result: Record<string, unknown>): string {
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'screen-result-r1',
        summary: '出来上がりの画面を確かめてください',
        options: [
          { key: 'ok', label: 'このとおりでよい', consequence: 'PR へ' },
          { key: 'fix', label: '直してほしい', consequence: '直す' },
        ],
        freeTextRequired: false,
      },
    ],
  };
  const payload = { round: 1, htmlBase64: btoa('<p>mock</p>'), ...result };
  return [
    '# 出来上がりの確認（1 回目）',
    `\`\`\`json:options\n${JSON.stringify(options)}\n\`\`\``,
    `\`\`\`json:screen-result\n${JSON.stringify(payload)}\n\`\`\``,
  ].join('\n\n');
}
const DIFF_URL = '/workflow/tasks/7/screen-result-diff?round=1';
function viewOf(result: Record<string, unknown>): ScreenResultView {
  const parsed = parseScreenResult(question(result));
  if (!parsed?.ok) throw new Error('unreadable question');
  return parsed.view;
}
const diffView = () => viewOf({ imageUrl: null, darkImageUrl: null, diffUrl: DIFF_URL });

const DIFF = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,2 +1,2 @@',
  ' keep',
  '--- removed comment',
  '+added',
].join('\n');
const body = { files: ['a.ts', 'b.ts'], diff: DIFF, truncatedLines: 0 };
const answer = (json: unknown, ok = true) => ({ ok, json: async () => json });
const fetchMock = vi.fn();

function setup(view = diffView()) {
  const onSubmit = vi.fn();
  render(<ScreenMockResultCheck view={view} submitting={false} onSubmit={onSubmit} />);
  return { onSubmit };
}
const button = (name: string) => screen.getByRole('button', { name });
const line = (text: string) => screen.getByText(text, { normalizer: (s) => s });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('ScreenMockResultCheck with a code diff', () => {
  it('scene 6: shows the diff instead of the image', async () => {
    fetchMock.mockResolvedValue(answer(body));
    const { onSubmit } = setup();
    await screen.findByText('+added');
    expect(fetchMock.mock.calls[0][0]).toBe(`http://api.test${DIFF_URL}`);
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'diffFiles' })).toHaveTextContent('a.tsb.ts');
    expect(line('+added').className).not.toBe(line('--- removed comment').className);
    expect(screen.getByLabelText('diffLabel').innerHTML).not.toMatch(/amber|yellow/);
    fireEvent.click(button('ok'));
    expect(onSubmit).toHaveBeenCalledWith('ok', [
      { questionId: 'screen-result-r1', selectedKey: 'ok' },
    ]);
  });

  it('scene 6 through the question tab: the written question renders the diff', async () => {
    fetchMock.mockResolvedValue(answer(body));
    render(
      <WorkflowQuestionContent
        taskId={7}
        liveQuestion={null}
        intakeContent={question({ imageUrl: null, darkImageUrl: null, diffUrl: DIFF_URL })}
        applyResolvedQuestionStatus={vi.fn()}
        refetch={vi.fn()}
        setAdvanceError={vi.fn()}
      />,
    );
    expect(await screen.findByText('+added')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('scene 7: keeps the image without diffUrl', () => {
    setup(
      viewOf({ imageUrl: '/workflow/tasks/7/screen-result/result?round=1', darkImageUrl: null }),
    );
    expect(screen.getByAltText('imageAlt')).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('colours lines by their place in the hunk', () => {
    expect(classifyDiffLines(DIFF).map((l) => l.kind)).toEqual([
      'header',
      'header',
      'header',
      'hunk',
      'ctx',
      'del',
      'add',
    ]);
    expect(classifyDiffLines('')).toEqual([]);
  });

  it('ok stays disabled until the diff arrives', async () => {
    let arrive: (v: unknown) => void = () => {};
    fetchMock.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    setup();
    expect(button('ok')).toBeDisabled();
    arrive(answer(body));
    await waitFor(() => expect(button('ok')).toBeEnabled());
  });

  it.each([
    ['a rejected request', () => Promise.reject(new Error('offline'))],
    ['a 500', () => Promise.resolve(answer({ success: false }, false))],
    ['another shape', () => Promise.resolve(answer({ files: 'a.ts' }))],
    ['a negative cut count', () => Promise.resolve(answer({ ...body, truncatedLines: -1 }))],
    ['a fractional cut count', () => Promise.resolve(answer({ ...body, truncatedLines: 0.5 }))],
  ])('a failed diff blocks ok but not fix: %s', async (_name, respond) => {
    fetchMock.mockImplementation(respond);
    const { onSubmit } = setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('diffError');
    expect(button('okNeedsDiff')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('reasonLabel'), { target: { value: '直す' } });
    fireEvent.click(button('send'));
    expect(onSubmit).toHaveBeenCalledWith('直す', [
      { questionId: 'screen-result-r1', selectedKey: 'fix' },
    ]);
  });

  it('ok stays disabled until the diff that loaded behind another tab is shown', async () => {
    fetchMock.mockResolvedValue(answer(body));
    setup();
    fireEvent.click(screen.getByRole('tab', { name: 'tabMock' }));
    await screen.findByText('+added');
    expect(button('okNeedsDiff')).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'tabResult' }));
    expect(button('ok')).toBeEnabled();
    // Once seen, looking at the mock again does not take the approval away.
    fireEvent.click(screen.getByRole('tab', { name: 'tabMock' }));
    expect(button('ok')).toBeEnabled();
  });

  // A diff approved once is a new, unseen one when the same url is loaded again.
  const viaB = viewOf({
    imageUrl: null,
    darkImageUrl: null,
    diffUrl: '/workflow/tasks/7/screen-result-diff?round=2',
  });
  const viaImage = viewOf({
    imageUrl: '/workflow/tasks/7/screen-result/result?round=1',
    darkImageUrl: null,
  });
  const offline = () => Promise.reject(new Error('offline'));
  const http500 = () => Promise.resolve(answer({ success: false }, false));
  const misshapen = () => Promise.resolve(answer({ files: 'a.ts' }));
  const success = () => Promise.resolve(answer(body));
  const never = () => new Promise(() => {});

  async function returnToA(
    via: ScreenResultView,
    viaRespond: () => Promise<unknown>,
    again: () => Promise<unknown>,
  ) {
    fetchMock.mockImplementationOnce(success);
    const props = { submitting: false, onSubmit: vi.fn() };
    const { rerender } = render(<ScreenMockResultCheck view={diffView()} {...props} />);
    await waitFor(() => expect(button('ok')).toBeEnabled());
    fetchMock.mockImplementation(viaRespond);
    await act(async () => rerender(<ScreenMockResultCheck view={via} {...props} />));
    fetchMock.mockImplementation(again);
    await act(async () => rerender(<ScreenMockResultCheck view={diffView()} {...props} />));
  }

  it.each([
    ['B fails, then A fails', viaB, offline, offline],
    ['an image view, then A fails', viaImage, never, http500],
    ['another url, then A has another shape', viaB, success, misshapen],
  ])('a diff seen before does not approve a failed reload: %s', async (_n, via, first, again) => {
    await returnToA(via, first, again);
    expect(screen.getByRole('alert')).toHaveTextContent('diffError');
    expect(button('okNeedsDiff')).toBeDisabled();
  });

  it.each([
    ['another url still loading', viaB],
    ['an image view', viaImage],
  ])('a diff seen before does not approve while it reloads after %s', async (_n, via) => {
    await returnToA(via, never, never);
    expect(button('ok')).toBeDisabled();
    expect(screen.queryByText('+added')).not.toBeInTheDocument();
  });

  it('approves again once the reloaded diff is on screen', async () => {
    await returnToA(viaB, never, success);
    expect(await screen.findByText('+added')).toBeInTheDocument();
    expect(button('ok')).toBeEnabled();
  });

  it('says how many lines were cut', async () => {
    fetchMock.mockResolvedValue(answer({ ...body, truncatedLines: 100 }));
    setup();
    expect(await screen.findByText('diffTruncated|100')).toBeInTheDocument();
  });

  it('refuses a diffUrl outside the diff window', () => {
    const parsed = parseScreenResult(
      question({ imageUrl: null, darkImageUrl: null, diffUrl: 'http://evil.test/x' }),
    );
    expect(parsed).toMatchObject({ ok: false, reason: 'invalid_json' });
  });
});
