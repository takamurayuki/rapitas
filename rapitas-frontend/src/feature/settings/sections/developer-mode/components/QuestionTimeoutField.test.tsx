/**
 * QuestionTimeoutField.test
 *
 * Task 1654: the switch sends questionAutoAnswerEnabled, the minutes input
 * saves 5..240 on blur and refuses 4 and 241 without sending anything, and the
 * input is disabled with a note while RAPITAS_QUESTION_AUTO_ANSWER_MS wins.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { QuestionTimeoutField } from './QuestionTimeoutField';
import type { UserSettings } from '@/types';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

function renderField(overrides: Partial<UserSettings> = {}, onUpdateSettings = vi.fn()) {
  render(
    <QuestionTimeoutField
      settings={{ id: 1, ...overrides } as UserSettings}
      isSaving={false}
      onUpdateSettings={onUpdateSettings}
    />,
  );
  return onUpdateSettings;
}

const minutesInput = () => screen.getByLabelText('minutesLabel') as HTMLInputElement;

function enter(value: string) {
  fireEvent.change(minutesInput(), { target: { value } });
  fireEvent.blur(minutesInput());
}

describe('QuestionTimeoutField', () => {
  it('defaults to on and 15 minutes when the server has not sent the fields', () => {
    renderField();
    expect(screen.getByRole('switch', { name: 'toggleLabel' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(minutesInput().value).toBe('15');
  });

  it('the switch sends questionAutoAnswerEnabled:false, then true', () => {
    const onUpdate = renderField({ questionAutoAnswerEnabled: true });
    fireEvent.click(screen.getByRole('switch', { name: 'toggleLabel' }));
    expect(onUpdate).toHaveBeenLastCalledWith({ questionAutoAnswerEnabled: false });
  });

  it('turning it back on sends true', () => {
    const onUpdate = renderField({ questionAutoAnswerEnabled: false });
    fireEvent.click(screen.getByRole('switch', { name: 'toggleLabel' }));
    expect(onUpdate).toHaveBeenLastCalledWith({ questionAutoAnswerEnabled: true });
  });

  it('saves 5 and 240 on blur', () => {
    const onUpdate = renderField({ questionAutoAnswerMinutes: 15 });
    enter('5');
    expect(onUpdate).toHaveBeenLastCalledWith({ questionAutoAnswerMinutes: 5 });
    enter('240');
    expect(onUpdate).toHaveBeenLastCalledWith({ questionAutoAnswerMinutes: 240 });
  });

  it.each(['4', '241', '', '12.5'])(
    'refuses %s: nothing is sent, an error shows, the value returns',
    (bad) => {
      const onUpdate = renderField({ questionAutoAnswerMinutes: 30 });
      enter(bad);
      expect(onUpdate).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toBe('rangeError');
      expect(minutesInput().value).toBe('30');
    },
  );

  it('does not re-send an unchanged value', () => {
    const onUpdate = renderField({ questionAutoAnswerMinutes: 30 });
    enter('30');
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('is disabled with a note while the env var overrides it', () => {
    renderField({ questionAutoAnswerMinutes: 30, questionAutoAnswerMinutesEnvOverride: 15 });
    expect(minutesInput().disabled).toBe(true);
    expect(screen.getByText('envOverride')).toBeTruthy();
  });
});
