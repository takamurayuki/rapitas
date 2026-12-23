/**
 * ThemeGoalField.test
 *
 * The theme form's default-goal select (task 2226): the five field states and
 * the value handed back to the form data.
 */
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ThemeGoalField } from './ThemeGoalField';

const list = vi.fn();

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: { id?: number }) =>
    values?.id === undefined ? key : `${key}:${values.id}`,
}));

vi.mock('@/app/goals/_hooks/goals-api', () => ({
  goalsApi: { list: () => list() },
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), debug: vi.fn() }),
}));

const GOALS = [
  { id: 3, name: 'Goal three' },
  { id: 4, name: 'Goal four' },
];

async function renderField(value: number | null) {
  const onChange = vi.fn();
  const view = render(<ThemeGoalField value={value} onChange={onChange} />);
  await act(async () => {});
  const select = screen.getByLabelText('defaultGoalLabel') as HTMLSelectElement;
  return { onChange, select, view };
}

const optionTexts = (select: HTMLSelectElement) => [...select.options].map((o) => o.textContent);

describe('ThemeGoalField', () => {
  beforeEach(() => {
    list.mockReset();
    list.mockResolvedValue(GOALS);
  });

  it('lists None first, then each goal, with the current one selected', async () => {
    const { select } = await renderField(4);
    expect(optionTexts(select)).toEqual(['defaultGoalNone', 'Goal three', 'Goal four']);
    expect(select.value).toBe('4');
    expect(select.disabled).toBe(false);
    expect(screen.getByText('defaultGoalHint')).toBeTruthy();
  });

  it('reports the chosen id as a number and None as null', async () => {
    const { select, onChange } = await renderField(3);
    fireEvent.change(select, { target: { value: '4' } });
    expect(onChange).toHaveBeenLastCalledWith(4);
    fireEvent.change(select, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('disables the field when there are no goals', async () => {
    list.mockResolvedValue([]);
    const { select } = await renderField(null);
    expect(select.disabled).toBe(true);
    expect(optionTexts(select)).toEqual(['defaultGoalEmpty']);
  });

  it('lets an unlisted goal be removed', async () => {
    list.mockResolvedValue([]);
    const { select, onChange } = await renderField(9);
    expect(select.disabled).toBe(false);
    expect(optionTexts(select)).toEqual(['defaultGoalNone', 'defaultGoalUnlisted:9']);
    expect(select.value).toBe('9');
    fireEvent.change(select, { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('keeps the value while loading', async () => {
    list.mockReturnValue(new Promise(() => {}));
    const { select, onChange } = await renderField(4);
    expect(select.disabled).toBe(true);
    expect(optionTexts(select)).toEqual(['defaultGoalLoading']);
    expect(select.value).toBe('4');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('disables the field, keeps the value and says why when the list fails', async () => {
    list.mockRejectedValue(new Error('boom'));
    const { select, onChange } = await renderField(4);
    expect(select.disabled).toBe(true);
    expect(optionTexts(select)).toEqual(['defaultGoalFetchFailed']);
    expect(select.value).toBe('4');
    expect(screen.getByText('defaultGoalFetchFailedReason')).toBeTruthy();
    expect(screen.queryByText('defaultGoalHint')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
