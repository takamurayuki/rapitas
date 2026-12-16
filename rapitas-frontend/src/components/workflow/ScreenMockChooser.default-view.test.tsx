/**
 * ScreenMockChooser.default-view.test
 *
 * Pins what a person sees first: one mock shown large (the three-up list squeezes
 * each mock too narrow to judge), without the key-hint line, and without taking focus.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ScreenMockChooser } from './ScreenMockChooser';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

const MOCKS = [1, 2, 3].map((n) => ({
  id: `mock-${n}`,
  summary: `狙い${n}`,
  html: `<p>日本語の案 ${n}</p>`,
}));

async function setup() {
  const onSubmit = vi.fn();
  render(
    <ScreenMockChooser
      questionId="screen-mock-r1"
      mocks={MOCKS}
      submitting={false}
      onSubmit={onSubmit}
    />,
  );
  await act(async () => {});
  return { onSubmit };
}

describe('ScreenMockChooser default view', () => {
  it('opens on the first mock shown large, not on the three-up list', async () => {
    await setup();
    expect(screen.getByTestId('screen-mock-viewer')).toBeTruthy();
    expect(screen.getByTestId('screen-mock-viewer-tab-mock-1').getAttribute('aria-current')).toBe(
      'true',
    );
    expect(screen.queryByTestId('screen-mock-choice-mock-1')).toBeNull();
  });

  it('does not take focus when it opens by itself', async () => {
    await setup();
    expect(document.activeElement).toBe(document.body);
  });

  it('shows no key-hint line', async () => {
    await setup();
    expect(screen.getByTestId('screen-mock-viewer').textContent).not.toContain('keysHint');
  });

  it('keeps previous, next and choose together at the right edge', async () => {
    await setup();
    const row = screen.getByTestId('screen-mock-viewer-select').parentElement as HTMLElement;
    expect(row.contains(screen.getByTestId('screen-mock-viewer-prev'))).toBe(true);
    expect(row.contains(screen.getByTestId('screen-mock-viewer-next'))).toBe(true);
    expect(row.className).toContain('justify-end');
  });

  it('still reaches the list, with none-of-these, through back', async () => {
    await setup();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
    expect(screen.getByTestId('screen-mock-choice-none')).toBeTruthy();
    expect(screen.getAllByTestId(/^screen-mock-choice-mock-/)).toHaveLength(3);
  });

  it('chooses from the default view with the usual answer shape', async () => {
    const { onSubmit } = await setup();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][1]).toEqual([
      { questionId: 'screen-mock-r1', selectedKey: 'mock-1' },
    ]);
  });

  describe('asking for a redo from the large view', () => {
    const reason = () => screen.getByTestId('screen-mock-viewer-reason') as HTMLTextAreaElement;
    const reject = () => screen.getByTestId('screen-mock-viewer-reject') as HTMLButtonElement;

    it('offers a reason field whose send button stays off until something is written', async () => {
      await setup();
      expect(reject().disabled).toBe(true);
      fireEvent.change(reason(), { target: { value: '\u3000 ' } });
      expect(reject().disabled).toBe(true);
      fireEvent.change(reason(), { target: { value: '一覧を上に' } });
      expect(reject().disabled).toBe(false);
    });

    it('sends none with the trimmed reason alone, once', async () => {
      const { onSubmit } = await setup();
      fireEvent.change(reason(), { target: { value: '  一覧を上に  ' } });
      fireEvent.click(reject());
      fireEvent.click(reject());
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith('一覧を上に', [
        { questionId: 'screen-mock-r1', selectedKey: 'none' },
      ]);
    });

    it('keeps the written reason when the reader goes to the list', async () => {
      await setup();
      fireEvent.change(reason(), { target: { value: '色は今のまま' } });
      fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
      fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
      expect((screen.getByTestId('screen-mock-reason') as HTMLTextAreaElement).value).toBe(
        '色は今のまま',
      );
    });

    it('arrow keys typed in the reason field do not switch the mock', async () => {
      await setup();
      fireEvent.keyDown(reason(), { key: 'ArrowRight' });
      expect(screen.getByTestId('screen-mock-viewer-tab-mock-1').getAttribute('aria-current')).toBe(
        'true',
      );
    });
  });
});
