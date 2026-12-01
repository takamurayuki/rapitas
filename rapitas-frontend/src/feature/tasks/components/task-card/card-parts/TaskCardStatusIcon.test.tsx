/**
 * TaskCardStatusIcon.test
 *
 * The running border follows actual agent execution: blue while running, amber
 * while waiting for input, absent otherwise.
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { Task } from '@/types';
import type { TaskCardHook } from '../useTaskCard';
import { TaskCardStatusIcon } from './TaskCardStatusIcon';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

const task = { id: 1, title: 'T', status: 'in-progress' } as Task;

const status = {
  label: 'statusInProgress',
  color: 'text-blue-700',
  bgColor: 'bg-blue-50',
  borderColor: 'border-l-blue-500',
};

function draw(executionStatus: string | null, isWaitingForInput = false) {
  const tc = {
    executionStatus,
    isWaitingForInput,
    currentStatus: status,
    waitingAmberConfig: { ...status, label: 'waitingForInput' },
  } as unknown as TaskCardHook;
  return render(<TaskCardStatusIcon task={task} tc={tc} />).container;
}

const strokes = (container: HTMLElement) =>
  new Set(
    [...container.querySelectorAll('[data-border-spinner] rect')].map((r) =>
      r.getAttribute('stroke'),
    ),
  );

describe('TaskCardStatusIcon', () => {
  it('spins blue while running', () => {
    expect(strokes(draw('running'))).toEqual(new Set(['#3b82f6']));
  });

  it('spins amber while waiting for input', () => {
    expect(strokes(draw('waiting_for_input', true))).toEqual(new Set(['#f59e0b']));
  });

  it('draws no spinner without an execution', () => {
    expect(draw(null).querySelector('[data-border-spinner]')).toBeNull();
  });

  // A workflow paused on question.md has no live execution row.
  it('draws no spinner when only a question is awaited', () => {
    expect(draw(null, true).querySelector('[data-border-spinner]')).toBeNull();
  });
});
