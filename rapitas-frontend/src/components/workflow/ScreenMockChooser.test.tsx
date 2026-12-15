/**
 * ScreenMockChooser.test
 *
 * Component tests for the three-mock chooser: sandboxed iframes, choosing a
 * mock, "none of these" with a mandatory reason, blocked states, reset on a
 * new round and the locked state while submitting.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ScreenMockChooser } from './ScreenMockChooser';
import type { ScreenMockItem } from './screen-mock-payload';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));

const MOCKS: ScreenMockItem[] = [1, 2, 3].map((n) => ({
  id: `mock-${n}`,
  summary: `狙い${n}`,
  html: `<p>日本語の案 ${n}</p>`,
}));

const flush = () => act(async () => {});

async function setup(over: Partial<React.ComponentProps<typeof ScreenMockChooser>> = {}) {
  const onSubmit = vi.fn();
  const utils = render(
    <ScreenMockChooser
      questionId="screen-mock-r1"
      mocks={MOCKS}
      submitting={false}
      onSubmit={onSubmit}
      {...over}
    />,
  );
  await flush();
  return { onSubmit, ...utils };
}

const submitButton = () => screen.getByTestId('screen-mock-submit') as HTMLButtonElement;

describe('ScreenMockChooser', () => {
  it('renders three sandboxed iframes side by side', async () => {
    const { container } = await setup();
    const frames = container.querySelectorAll('iframe');
    expect(frames).toHaveLength(3);
    frames.forEach((f, i) => {
      expect(f.getAttribute('sandbox')).toBe('');
      expect(f.getAttribute('srcdoc')).toBe(`<p>日本語の案 ${i + 1}</p>`);
    });
    expect(screen.getByText('狙い2')).toBeTruthy();
  });

  it.each([0, 2, 4])('blocks selection when mock count is %i', async (n) => {
    const mocks = Array.from({ length: n }, (_, i) => ({ ...MOCKS[0], id: `mock-${i + 1}` }));
    const { container, onSubmit } = await setup({ mocks });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(['decode', 'empty_html', 'invalid_json', 'round_mismatch'] as const)(
    'blocks when %s is reported by the caller',
    async (blockedReason) => {
      const { container } = await setup({ blockedReason });
      expect(screen.getByRole('alert').textContent).toContain(`blocked.${blockedReason}`);
      expect(container.querySelectorAll('iframe')).toHaveLength(0);
      expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
    },
  );

  it('disables submit until a choice is made', async () => {
    const { onSubmit } = await setup();
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(submitButton());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits the chosen mock with its id', async () => {
    const { onSubmit } = await setup({ questionId: 'screen-mock-r3' });
    fireEvent.click(screen.getByTestId('screen-mock-choice-mock-2'));
    expect(submitButton().disabled).toBe(false);
    fireEvent.click(submitButton());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-2|狙い2', [
      { questionId: 'screen-mock-r3', selectedKey: 'mock-2' },
    ]);
  });

  it.each(['', '   ', '　　', ' 　 '])(
    'blocks none-of-these with empty or blank reason (%j)',
    async (reason) => {
      const { onSubmit } = await setup();
      fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
      fireEvent.change(screen.getByTestId('screen-mock-reason'), { target: { value: reason } });
      expect(submitButton().disabled).toBe(true);
      fireEvent.click(submitButton());
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it('shows the reason field only after none-of-these is chosen', async () => {
    await setup();
    expect(screen.queryByTestId('screen-mock-reason')).toBeNull();
    fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
    expect(screen.getByTestId('screen-mock-reason')).toBeTruthy();
  });

  it('submits none with the trimmed reason only', async () => {
    const { onSubmit } = await setup();
    fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
    fireEvent.change(screen.getByTestId('screen-mock-reason'), {
      target: { value: '　 一覧を上にしたい \n' },
    });
    fireEvent.click(submitButton());
    expect(onSubmit).toHaveBeenCalledWith('一覧を上にしたい', [
      { questionId: 'screen-mock-r1', selectedKey: 'none' },
    ]);
  });

  it('resets selection when round changes', async () => {
    const { rerender } = await setup();
    fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
    fireEvent.change(screen.getByTestId('screen-mock-reason'), { target: { value: '理由' } });
    rerender(
      <ScreenMockChooser
        questionId="screen-mock-r2"
        mocks={MOCKS}
        submitting={false}
        onSubmit={vi.fn()}
      />,
    );
    await flush();
    expect(screen.queryByTestId('screen-mock-reason')).toBeNull();
    expect(submitButton().disabled).toBe(true);
  });

  it('disables controls while submitting', async () => {
    const { onSubmit } = await setup({ submitting: true });
    expect((screen.getByTestId('screen-mock-choice-mock-1') as HTMLInputElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId('screen-mock-choice-none') as HTMLInputElement).disabled).toBe(true);
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(submitButton());
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
