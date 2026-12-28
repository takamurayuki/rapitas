/**
 * task-spec-non-development.test
 *
 * The new-task page asks for no deliverable, and posts none, unless the
 * selected theme is a development project (#2326). Rendered through the page
 * so the fields and the POST body are driven by the same theme as in
 * production.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
const router = { push: vi.fn() };
const searchParams = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => searchParams,
}));
vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));
vi.mock('@/utils/tauri', () => ({ getTaskDetailPath: (id: number) => `/tasks/${id}` }));
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
// Widgets with their own data loading; the theme picker is reduced to one button per theme.
vi.mock('@/components/ui/theme-picker', () => ({
  ThemePicker: ({
    themes,
    onChange,
  }: {
    themes: Array<{ id: number; name: string }>;
    onChange: (theme: { id: number; name: string }) => void;
  }) => (
    <>
      {themes.map((theme) => (
        <button key={theme.id} type="button" onClick={() => onChange(theme)}>
          {theme.name}
        </button>
      ))}
    </>
  ),
}));
vi.mock('@/feature/tasks/components/text/TaskTitleAutocomplete', () => ({
  default: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input aria-label="title" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock('@/feature/tasks/components/LabelSelector', () => ({ default: () => null }));
vi.mock('@/feature/tasks/components/dialog/ApplyTemplateDialog', () => ({ default: () => null }));
vi.mock('@/feature/intelligence/components/RelatedKnowledgePanel', () => ({
  RelatedKnowledgePanel: () => null,
}));
vi.mock('@/feature/intelligence/components/RelatedSearchMissPanel', () => ({
  RelatedSearchMissPanel: () => null,
}));

import NewTaskClient from '../NewTaskClient';
import { useTaskFormActions } from '../hooks/useTaskFormActions';

const posts: Array<Record<string, unknown>> = [];
const THEMES = [
  { id: 1, name: '開発テーマ', isDevelopment: true },
  { id: 2, name: '勉強テーマ', isDevelopment: false },
];

beforeEach(() => {
  posts.length = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: 9 }), { status: 200 });
    }
    const body = String(url).endsWith('/themes') ? THEMES : [];
    return new Response(JSON.stringify(body), { status: 200 });
  });
});

async function openPage(themeName?: string) {
  await act(async () => {
    render(<NewTaskClient />);
  });
  fireEvent.change(screen.getByLabelText('title'), { target: { value: '過去問を解く' } });
  if (themeName) chooseTheme(themeName);
}

const chooseTheme = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

/** The spec accordion is closed unless the theme is a development project. */
function openSpec() {
  if (!screen.queryByLabelText(/specGoals/)) fireEvent.click(screen.getByText('specTitle'));
}

/** A development task is refused without goals and a completion criterion. */
function fillRequired() {
  openSpec();
  fireEvent.change(screen.getByLabelText(/specGoals/), { target: { value: '理由が読める' } });
  fireEvent.change(screen.getByLabelText('specAcceptance'), { target: { value: '通る' } });
}

async function submit() {
  await act(async () => {
    fireEvent.submit(screen.getByLabelText('title').closest('form') as HTMLFormElement);
  });
}

const deliverableGroup = () => screen.queryByRole('radiogroup', { name: 'specDeliverable' });

describe('the new-task page', () => {
  it('shows no deliverable choice for a non-development theme', async () => {
    await openPage('勉強テーマ');
    openSpec();
    expect(screen.getByLabelText(/specGoals/)).toBeTruthy();
    expect(deliverableGroup()).toBeNull();
  });

  it('posts a non-development task from the page without a deliverable', async () => {
    await openPage('勉強テーマ');
    await submit();
    expect(posts).toHaveLength(1);
    expect(posts[0].themeId).toBe(2);
    expect('deliverable' in posts[0]).toBe(false);
  });

  it('posts no deliverable without a theme', async () => {
    await openPage();
    openSpec();
    expect(deliverableGroup()).toBeNull();
    await submit();
    expect(posts).toHaveLength(1);
    expect('deliverable' in posts[0]).toBe(false);
  });

  it('posts the chosen deliverable for a development theme', async () => {
    await openPage('開発テーマ');
    fillRequired();
    fireEvent.click(screen.getByRole('radio', { name: /deliverable\.report/ }));
    await submit();
    expect(posts).toHaveLength(1);
    expect(posts[0].deliverable).toBe('report');
  });

  it('drops a chosen deliverable when the theme is not development', async () => {
    await openPage('開発テーマ');
    openSpec();
    fireEvent.click(screen.getByRole('radio', { name: /deliverable\.report/ }));
    chooseTheme('勉強テーマ');
    await submit();
    expect(posts).toHaveLength(1);
    expect('deliverable' in posts[0]).toBe(false);
  });
});

describe('the form actions submit', () => {
  it('posts no deliverable for a non-development theme', async () => {
    const values = {
      title: '過去問を解く',
      description: '',
      priority: 'medium' as const,
      themeId: 2,
      selectedLabelIds: [],
      estimatedHours: '',
      dueDate: '',
      workflowMode: 'comprehensive' as const,
      isWorkflowModeOverride: false,
      goals: '',
      constraints: '',
      acceptanceCriteria: '',
      userAcceptanceChecks: '',
      outOfScope: '',
      startConditions: '',
      deliverable: 'pr' as const,
      selectedTheme: THEMES[1] as never,
      globalSettings: null,
    };
    const noop = () => {};
    const { result } = renderHook(() =>
      useTaskFormActions(values, {
        setTitle: noop,
        setDescription: noop,
        setPriority: noop,
        setEstimatedHours: noop,
        setSelectedLabelIds: noop,
        setGoals: noop,
        setConstraints: noop,
        setAcceptanceCriteria: noop,
      }),
    );
    await act(async () => {
      await result.current.handleSubmit();
    });
    expect(posts).toHaveLength(1);
    expect('deliverable' in posts[0]).toBe(false);
  });
});
