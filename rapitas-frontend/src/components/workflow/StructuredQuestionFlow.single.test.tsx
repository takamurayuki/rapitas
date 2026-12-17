/**
 * StructuredQuestionFlow.single.test
 *
 * B8/B9 of the result-check screen (#1978): a one-question flow sends on a single option press
 * without the confirm modal; two or more questions still end with the confirm modal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { StructuredQuestionFlow } from './StructuredQuestionFlow';
import type { StructuredQuestion } from './workflow-question-utils';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

const confirmMock = vi.fn();
vi.mock('../ui/dialog/ConfirmDialogProvider', () => ({
  useConfirmDialog: () => confirmMock,
}));

const q = (id: string): StructuredQuestion => ({
  id,
  summary: `質問${id}`,
  options: [
    { key: 'A', label: `${id}-速度`, consequence: '速い' },
    { key: 'B', label: `${id}-品質`, consequence: '丁寧' },
  ],
  freeTextRequired: false,
  freeTextReason: null,
  recommendedKey: null,
  recommendedReason: null,
});

describe('StructuredQuestionFlow single question', () => {
  beforeEach(() => {
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(true);
  });

  it('StructuredQuestionFlow single question submits on select without confirm', async () => {
    const onSubmitAll = vi.fn();
    render(
      <StructuredQuestionFlow questions={[q('Q1')]} submitting={false} onSubmitAll={onSubmitAll} />,
    );
    fireEvent.click(screen.getByText('Q1-品質'));
    await waitFor(() => expect(onSubmitAll).toHaveBeenCalledTimes(1));
    const [text, selections] = onSubmitAll.mock.calls[0];
    expect(text).toContain('Q1-品質');
    expect(selections).toEqual([{ questionId: 'Q1', selectedKey: 'B' }]);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('sends once even when the option is pressed twice', async () => {
    const onSubmitAll = vi.fn();
    render(
      <StructuredQuestionFlow questions={[q('Q1')]} submitting={false} onSubmitAll={onSubmitAll} />,
    );
    const option = screen.getByText('Q1-速度');
    fireEvent.click(option);
    fireEvent.click(option);
    fireEvent.click(screen.getByText('Q1-品質'));
    await waitFor(() => expect(onSubmitAll).toHaveBeenCalledTimes(1));
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('disables the options while submitting and allows a resend after a failure', async () => {
    const onSubmitAll = vi.fn();
    const props = { questions: [q('Q1')], onSubmitAll };
    const { rerender } = render(<StructuredQuestionFlow {...props} submitting={false} />);
    fireEvent.click(screen.getByText('Q1-速度'));
    rerender(<StructuredQuestionFlow {...props} submitting={true} />);
    expect(screen.getByRole('button', { name: 'Q1-速度' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Q1-速度' }));
    expect(onSubmitAll).toHaveBeenCalledTimes(1);
    // The parent flips submitting back to false when the send failed: pressing works again.
    rerender(<StructuredQuestionFlow {...props} submitting={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Q1-速度' }));
    expect(onSubmitAll).toHaveBeenCalledTimes(2);
  });
});

describe('StructuredQuestionFlow single free-text question', () => {
  beforeEach(() => {
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(true);
  });

  // Constraint 6: only the lone CHOICE question loses its modal; a free-text one keeps it.
  it('StructuredQuestionFlow single free-text question keeps confirm', async () => {
    const onSubmitAll = vi.fn();
    const freeText: StructuredQuestion = {
      ...q('F1'),
      options: [],
      freeTextRequired: true,
      freeTextReason: '秘匿情報のため',
    };
    render(
      <StructuredQuestionFlow
        questions={[freeText]}
        submitting={false}
        onSubmitAll={onSubmitAll}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('questionPanel.freeTextPlaceholder'), {
      target: { value: '自由記述の答え' },
    });
    fireEvent.click(screen.getByText('intakeQuestionFlow.submitAll'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onSubmitAll).toHaveBeenCalledTimes(1));
  });
});

describe('StructuredQuestionFlow multi question', () => {
  beforeEach(() => {
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(true);
  });

  it('StructuredQuestionFlow multi question still confirms', async () => {
    const onSubmitAll = vi.fn();
    render(
      <StructuredQuestionFlow
        questions={[q('Q1'), q('Q2')]}
        submitting={false}
        onSubmitAll={onSubmitAll}
      />,
    );
    // Not the last question: choosing an option only selects, it never sends.
    fireEvent.click(screen.getByText('Q1-速度'));
    expect(onSubmitAll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('intakeQuestionFlow.nextQuestion'));
    fireEvent.click(screen.getByText('Q2-品質'));
    expect(onSubmitAll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('intakeQuestionFlow.submitAll'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onSubmitAll).toHaveBeenCalledTimes(1));
  });
});
