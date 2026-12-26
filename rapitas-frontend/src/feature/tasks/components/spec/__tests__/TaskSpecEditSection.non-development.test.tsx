/**
 * TaskSpecEditSection.non-development.test
 *
 * A task the person does themselves (study and the like) has no agent
 * deliverable (#2326): the detail neither shows one nor writes one, while a
 * development task stays as it was. Rendered through CompactTaskDetailCard,
 * which is what decides `isDevelopment` in production.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));
vi.mock('@/lib/api-client', () => ({ clearApiCache: vi.fn() }));
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
// The card's other sections load their own data and have nothing to do with the spec.
vi.mock('@/app/tasks/[id]/components/NoteLinksSection', () => ({ default: () => null }));
vi.mock('@/feature/tasks/components/FileUploader', () => ({ default: () => null }));
vi.mock('@/feature/tasks/components/LabelSelector', () => ({ default: () => null }));
vi.mock('@/feature/tasks/components/detail/CiStatusBadge', () => ({ default: () => null }));
vi.mock('@/feature/tasks/components/detail/CompactTaskDetailHeader', () => ({
  default: () => null,
}));
vi.mock('@/feature/tasks/components/detail/CompactTaskDetailWorkloadSection', () => ({
  default: () => null,
}));
vi.mock('@/feature/tasks/components/detail/TaskAcceptanceCriteriaSection', () => ({
  default: () => null,
}));
vi.mock('@/feature/tasks/components/detail/CompactTaskDetailCard.helpers', () => ({
  RecurrenceSelectorWithAccordionClose: () => null,
  toDateTimeLocal: () => '',
}));

import CompactTaskDetailCard from '../../detail/CompactTaskDetailCard';
import type { Task } from '@/types';

const patches: Array<Record<string, unknown>> = [];

const baseTask = {
  id: 2326,
  title: '応用情報の過去問を解く',
  goals: '["午前を解けるようになる"]',
  acceptanceCriteria: '["過去問を1回分解く"]',
  deliverable: null,
  criteriaRevision: 'rev-1',
  createdAt: '2026-12-26T00:00:00Z',
  updatedAt: '2026-12-26T00:00:00Z',
};

beforeEach(() => {
  patches.length = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') patches.push(JSON.parse(String(init.body)));
    const body = String(url).endsWith('/dependencies') ? { prerequisites: [] } : {};
    return new Response(JSON.stringify(body), { status: 200 });
  });
});

function renderDetail(isDevelopment: boolean, deliverable: string | null = null) {
  const task = { ...baseTask, deliverable, theme: { isDevelopment } } as unknown as Task;
  render(<CompactTaskDetailCard task={task} onStatusUpdate={vi.fn()} />);
  fireEvent.click(screen.getByText('specTitle'));
}

const edit = () => fireEvent.click(screen.getByText('specEdit'));

async function save() {
  await act(async () => {
    fireEvent.click(screen.getByText('specSave'));
  });
}

describe('a non-development task', () => {
  it('hides the deliverable on a non-development task', () => {
    renderDetail(false);
    expect(screen.getByText('午前を解けるようになる')).toBeTruthy();
    expect(screen.queryByText('specDeliverable')).toBeNull();
    expect(screen.queryByText('deliverable.pr')).toBeNull();
    edit();
    expect(screen.getByLabelText(/specGoals/)).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: 'specDeliverable' })).toBeNull();
  });

  it('saves without a deliverable on a non-development task', async () => {
    renderDetail(false);
    edit();
    fireEvent.change(screen.getByLabelText(/specGoals/), {
      target: { value: '午後も解けるようになる' },
    });
    await save();
    expect(patches).toHaveLength(1);
    expect(patches[0].goals).toEqual(['午後も解けるようになる']);
    expect('deliverable' in patches[0]).toBe(false);
  });

  it('keeps a stored deliverable untouched on a non-development task', async () => {
    renderDetail(false, 'report');
    expect(screen.queryByText('deliverable.report')).toBeNull();
    edit();
    await save();
    expect(patches).toHaveLength(1);
    expect('deliverable' in patches[0]).toBe(false);
  });
});

describe('a task without a theme', () => {
  it('neither shows nor saves a deliverable', async () => {
    render(<CompactTaskDetailCard task={baseTask as unknown as Task} onStatusUpdate={vi.fn()} />);
    fireEvent.click(screen.getByText('specTitle'));
    expect(screen.queryByText('specDeliverable')).toBeNull();
    edit();
    await save();
    expect('deliverable' in patches[0]).toBe(false);
  });
});

describe('a development task', () => {
  it('names PR when none is stored', () => {
    renderDetail(true);
    expect(screen.getByText('deliverable.pr')).toBeTruthy();
  });

  it('names the stored report', () => {
    renderDetail(true, 'report');
    expect(screen.getByText('deliverable.report')).toBeTruthy();
  });

  it('saves PR when none is stored', async () => {
    renderDetail(true);
    edit();
    await save();
    expect(patches[0].deliverable).toBe('pr');
  });
});
