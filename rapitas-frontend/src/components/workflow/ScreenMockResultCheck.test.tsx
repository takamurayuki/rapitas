/**
 * ScreenMockResultCheck.test
 *
 * B1-B7 of the result-check screen (#1978): switching between the finished image and the chosen
 * mock (#2248), dark view, missing image, modal-free single send, reason field, failed send, and a
 * new round.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ScreenMockResultCheck } from './ScreenMockResultCheck';
import type { ScreenResultView } from './screen-mock-result-payload';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://api.test' }));
vi.mock('./ScreenMockFrame', () => ({
  ScreenMockFrame: ({ title, html }: { title: string; html: string }) => (
    <div data-testid="mock-frame" title={title}>
      {html}
    </div>
  ),
}));
// The confirm dialog must never be reached from this screen.
const confirmMock = vi.fn();
vi.mock('../ui/dialog/ConfirmDialogProvider', () => ({ useConfirmDialog: () => confirmMock }));

const view = (round = 1, dark = false): ScreenResultView => ({
  round,
  questionId: `screen-result-r${round}`,
  html: '<p>選んだ案</p>',
  imageUrl: `/workflow/tasks/7/screen-result/result?round=${round}`,
  darkImageUrl: dark ? `/workflow/tasks/7/screen-result/result-dark?round=${round}` : null,
});

function setup(over: Partial<React.ComponentProps<typeof ScreenMockResultCheck>> = {}) {
  const onSubmit = vi.fn();
  const props = { view: view(), submitting: false, onSubmit, ...over };
  const utils = render(<ScreenMockResultCheck {...props} />);
  return { onSubmit, props, ...utils };
}
const loadImage = () => fireEvent.load(screen.getByAltText('imageAlt'));
const openTab = (name: 'tabResult' | 'tabMock') =>
  fireEvent.click(screen.getByRole('tab', { name }));

describe('ScreenMockResultCheck', () => {
  beforeEach(() => confirmMock.mockReset());

  it('shows the result first and switches to the chosen mock, never both (B1)', () => {
    setup();
    const image = screen.getByAltText('imageAlt');
    expect(image).toBeVisible();
    expect(image).toHaveAttribute(
      'src',
      'http://api.test/workflow/tasks/7/screen-result/result?round=1',
    );
    expect(screen.queryByTestId('mock-frame')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'tabResult' })).toHaveAttribute('aria-selected', 'true');

    openTab('tabMock');
    const frame = screen.getByTestId('mock-frame');
    expect(frame).toBeVisible();
    expect(frame).toHaveTextContent('<p>選んだ案</p>');
    expect(image).not.toBeVisible();
    // The image is outside the mock frame, never inside it.
    expect(frame).not.toContainElement(image);
    expect(screen.getByRole('tab', { name: 'tabMock' })).toHaveAttribute('aria-selected', 'true');
    // Neither side shares the row with the other.
    expect(frame.closest('section')?.innerHTML).not.toContain('grid-cols');
    expect(frame.closest('section')?.className).not.toContain('grid');

    openTab('tabResult');
    expect(image).toBeVisible();
    expect(screen.queryByTestId('mock-frame')).not.toBeInTheDocument();
  });

  it('keeps the tabs and shows the failure when the image fails', () => {
    setup();
    fireEvent.error(screen.getByAltText('imageAlt'));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tabpanel')).toHaveTextContent('imageMissing');
    expect(screen.getByTestId('screen-result-image-scroll')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'ok' })).toBeDisabled();
  });

  it('keeps the dark choice, the reason and the load state across tabs', () => {
    setup({ view: view(1, true) });
    fireEvent.click(screen.getByText('dark'));
    fireEvent.change(screen.getByLabelText('reasonLabel'), { target: { value: '余白' } });
    openTab('tabMock');
    // The image finishes loading while the mock is shown.
    loadImage();
    expect(screen.getByRole('button', { name: 'ok' })).toBeEnabled();
    openTab('tabResult');
    expect(screen.getByAltText('imageAltDark')).toBeVisible();
    expect(screen.getByText('dark')).toHaveAttribute('aria-pressed', 'true');
    expect((screen.getByLabelText('reasonLabel') as HTMLTextAreaElement).value).toBe('余白');
    expect(screen.getByRole('button', { name: 'ok' })).toBeEnabled();
  });

  it('opens a new round on the result tab', () => {
    const { props, rerender } = setup();
    openTab('tabMock');
    rerender(<ScreenMockResultCheck {...props} view={view(2)} />);
    expect(screen.getByRole('tab', { name: 'tabResult' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByAltText('imageAlt')).toBeVisible();
    expect(screen.queryByTestId('mock-frame')).not.toBeInTheDocument();
  });

  it('puts the image full width in a vertical scroll box and the send button on the right', () => {
    setup({ view: view(1, true) });
    fireEvent.click(screen.getByText('dark'));
    const box = screen.getByTestId('screen-result-image-scroll');
    expect(box).toHaveClass('max-h-[70vh]', 'overflow-y-auto');
    for (const alt of ['imageAlt', 'imageAltDark']) {
      const image = screen.getByAltText(alt);
      expect(box).toContainElement(image);
      expect(image).toHaveClass('w-full', 'h-auto');
      expect(image).not.toHaveClass('object-contain');
      expect(image).not.toHaveClass('max-h-[70vh]');
    }
    expect(screen.getByRole('button', { name: 'send' })).toHaveClass('self-end');
  });

  it('ScreenMockResultCheck hides dark toggle when absent', () => {
    setup();
    expect(screen.queryByText('dark')).not.toBeInTheDocument();
  });

  it('offers the dark image when there is one (B2)', () => {
    setup({ view: view(1, true) });
    fireEvent.click(screen.getByText('dark'));
    expect(screen.getByAltText('imageAltDark')).toHaveAttribute(
      'src',
      'http://api.test/workflow/tasks/7/screen-result/result-dark?round=1',
    );
    fireEvent.click(screen.getByText('light'));
    expect(screen.queryByAltText('imageAltDark')).not.toBeInTheDocument();
  });

  it('ScreenMockResultCheck disables ok on image error', () => {
    const { onSubmit } = setup();
    // Not loaded yet: approving an unseen image is not possible either.
    expect(screen.getByRole('button', { name: 'ok' })).toBeDisabled();
    fireEvent.error(screen.getByAltText('imageAlt'));
    expect(screen.getByText('imageMissing')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ok' })).toBeDisabled();
    // 「直してほしい」 stays usable.
    fireEvent.change(screen.getByLabelText('reasonLabel'), { target: { value: '余白を詰める' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(onSubmit).toHaveBeenCalledWith('余白を詰める', [
      { questionId: 'screen-result-r1', selectedKey: 'fix' },
    ]);
  });

  it('ScreenMockResultCheck submits ok once without confirm', () => {
    const { onSubmit } = setup();
    loadImage();
    const ok = screen.getByRole('button', { name: 'ok' });
    expect(ok).toBeEnabled();
    fireEvent.click(ok);
    fireEvent.click(ok);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('ok', [
      { questionId: 'screen-result-r1', selectedKey: 'ok' },
    ]);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('disables the buttons while submitting', () => {
    setup({ submitting: true });
    loadImage();
    expect(screen.getByRole('button', { name: 'ok' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('reasonLabel'), { target: { value: 'あ' } });
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
  });

  it('ScreenMockResultCheck blocks empty and whitespace reason', () => {
    const { onSubmit } = setup();
    const send = screen.getByRole('button', { name: 'send' });
    const box = screen.getByLabelText('reasonLabel');
    expect(box).toBeVisible();
    expect(send).toBeDisabled();
    for (const v of [' ', '   ', '\u3000\u3000', ' \n\t\u3000']) {
      fireEvent.change(box, { target: { value: v } });
      expect(send).toBeDisabled();
      fireEvent.click(send);
    }
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('ScreenMockResultCheck sends reason as answer body', () => {
    const { onSubmit } = setup();
    fireEvent.change(screen.getByLabelText('reasonLabel'), {
      target: { value: '  ボタンを大きく  ' },
    });
    const send = screen.getByRole('button', { name: 'send' });
    fireEvent.click(send);
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('ボタンを大きく', [
      { questionId: 'screen-result-r1', selectedKey: 'fix' },
    ]);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('ScreenMockResultCheck keeps text and allows retry on failure', () => {
    const { onSubmit, props, rerender } = setup();
    const box = screen.getByLabelText('reasonLabel') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '直す' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    rerender(<ScreenMockResultCheck {...props} submitting={true} />);
    // The parent reports the failure: submitting goes back to false and an error is shown.
    rerender(<ScreenMockResultCheck {...props} submitting={false} error="サーバーが落ちた" />);
    expect(screen.getByRole('alert')).toHaveTextContent('サーバーが落ちた');
    expect(box.value).toBe('直す');
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it('ScreenMockResultCheck resets on new round', () => {
    const { props, rerender } = setup();
    fireEvent.change(screen.getByLabelText('reasonLabel'), { target: { value: '前回の文章' } });
    loadImage();
    rerender(<ScreenMockResultCheck {...props} view={view(2)} />);
    expect((screen.getByLabelText('reasonLabel') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByAltText('imageAlt')).toHaveAttribute(
      'src',
      'http://api.test/workflow/tasks/7/screen-result/result?round=2',
    );
    // The earlier round's loaded state is not reused for the new image.
    expect(screen.getByRole('button', { name: 'ok' })).toBeDisabled();
  });

  it('shows why nothing can be answered when the block is unreadable', () => {
    setup({ view: null, blockedReason: 'round_mismatch' });
    expect(screen.getByRole('alert')).toHaveTextContent('blocked.round_mismatch');
    expect(screen.queryByRole('button', { name: 'ok' })).not.toBeInTheDocument();
  });
});

describe('ScreenMockResultCheck without a mock (#2056)', () => {
  const noMock = (imageUrl: string | null): ScreenResultView => ({
    ...view(),
    html: null,
    imageUrl,
  });

  it('shows no mock column and lets ok be pressed without any image', () => {
    const { onSubmit } = setup({ view: noMock(null) });
    expect(screen.queryByTestId('mock-frame')).not.toBeInTheDocument();
    expect(screen.queryByText('mockTitle')).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByText('imageMissing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'ok' }));
    expect(onSubmit).toHaveBeenCalledWith('ok', [
      { questionId: 'screen-result-r1', selectedKey: 'ok' },
    ]);
  });

  it('shows no tabs without a mock', () => {
    setup({ view: noMock(view().imageUrl) });
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
    expect(screen.getByAltText('imageAlt')).toBeVisible();
  });

  it('uses the full width for the image', () => {
    setup({ view: noMock(view().imageUrl) });
    expect(screen.getByAltText('imageAlt').closest('section')?.className).not.toContain(
      'grid-cols-2',
    );
  });

  it('keeps ok disabled while the image is loading', () => {
    setup({ view: noMock(view().imageUrl) });
    const ok = screen.getByRole('button', { name: 'ok' });
    expect(ok).toBeDisabled();
    loadImage();
    expect(ok).toBeEnabled();
  });

  it('treats a failed image as no image without a mock', () => {
    const { onSubmit } = setup({ view: noMock(view().imageUrl) });
    fireEvent.error(screen.getByAltText('imageAlt'));
    expect(screen.getByText('imageMissing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'ok' }));
    expect(onSubmit).toHaveBeenCalledWith('ok', [
      { questionId: 'screen-result-r1', selectedKey: 'ok' },
    ]);
  });

  it('still disables ok while submitting without an image', () => {
    setup({ view: noMock(null), submitting: true });
    expect(screen.getByRole('button', { name: 'ok' })).toBeDisabled();
  });
});
