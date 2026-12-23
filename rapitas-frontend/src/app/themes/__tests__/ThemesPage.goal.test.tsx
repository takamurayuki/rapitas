/**
 * ThemesPage.goal.test
 *
 * From the theme screen's controls to the request body (task 2226): the goal
 * chosen or removed in the create and edit forms reaches POST /themes and
 * PATCH /themes/:id as projectId. The edit list and the create form are also
 * rendered on their own, as the entry points of the goal and category fields.
 */
import { useState, type ComponentProps } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Theme } from '@/types';
import ThemesPage from '../page';
import { ThemeForm } from '../_components/theme-form';
import { ThemeList } from '../_components/theme-list';
import { useThemeCrud } from '../_hooks/useThemeCrud';
import { defaultFormData, type FormData } from '../_hooks/useThemesPage';

const list = vi.fn();
const showToast = vi.fn();

// Stable identities: useThemeCrud and the page read these on every render.
const t = (key: string) => key;

vi.mock('next-intl', () => ({ useTranslations: () => t }));
vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast }),
}));
vi.mock('@/components/ui/dialog/ConfirmDialogProvider', () => ({
  useConfirmDialog: () => () => Promise.resolve(true),
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/stores/filter-data-store', () => ({
  useFilterDataStore: (selector: (s: { clearCache: () => void }) => unknown) =>
    selector({ clearCache: vi.fn() }),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), debug: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));
vi.mock('@/app/goals/_hooks/goals-api', () => ({
  goalsApi: { list: () => list() },
}));

const CATEGORY = { id: 1, name: 'Cat', color: '#000000', icon: null };
const THEME = {
  id: 5,
  name: 'Theme A',
  color: '#8B5CF6',
  categoryId: 1,
  sortOrder: 0,
  projectId: 3,
} as unknown as Theme;

let fetchMock: ReturnType<typeof vi.fn>;

const reply = (body: unknown) => ({
  ok: true,
  status: 200,
  json: () => Promise.resolve(body),
  text: () => Promise.resolve(JSON.stringify(body)),
});

/** The body of the first request made with the given method to a /themes URL. */
async function sentBody(method: 'POST' | 'PATCH'): Promise<Record<string, unknown>> {
  const find = () =>
    fetchMock.mock.calls.find(
      ([url, init]) => String(url).includes('/themes') && init?.method === method,
    );
  await waitFor(() => expect(find()).toBeTruthy());
  return JSON.parse(String(find()![1].body)) as Record<string, unknown>;
}

const goalSelect = () => screen.findByLabelText('defaultGoalLabel') as Promise<HTMLSelectElement>;

/** Waits until the goal list has arrived, then picks the given option. */
async function chooseGoal(value: string) {
  const select = await goalSelect();
  await waitFor(() => expect(select.disabled).toBe(false));
  fireEvent.change(select, { target: { value } });
}

async function openCreateForm() {
  render(<ThemesPage />);
  await screen.findByText('Theme A');
  fireEvent.click(screen.getByText('newTheme'));
  fireEvent.change(screen.getByLabelText('themeName'), { target: { value: 'New theme' } });
}

async function openEditFormFromList() {
  render(<ThemesPage />);
  await screen.findByText('Theme A');
  fireEvent.click(screen.getByTitle('edit'));
}

const noop = () => {};

/** The props ThemeForm needs besides the form data; none of them concern the goal. */
const IDLE_FORM_PROPS = {
  categories: [CATEGORY] as unknown as ComponentProps<typeof ThemeForm>['categories'],
  selectedCategoryId: 1,
  iconSearchQuery: '',
  setIconSearchQuery: noop,
  filteredIcons: [],
  debouncedIconSearchQuery: '',
  dirStatus: { checking: false, exists: null, isGitRepo: false },
  newFolderName: '',
  setNewFolderName: noop,
  isCreatingDir: false,
  showCreateFolder: false,
  branches: [],
  loadingBranches: false,
  branchError: null,
  setBranches: noop,
  setBranchError: noop,
  renderIcon: () => null,
  onCancel: noop,
  onCheckDirectory: noop,
  onFetchBranches: noop,
  onCreateDirectory: noop,
  onCreateNewFolder: noop,
};

const FORM: FormData = { ...defaultFormData, name: 'Theme A', categoryId: 1, projectId: 3 };

/** ThemeList with theme 5 open for editing, saving through the real useThemeCrud. */
function EditingList() {
  const [formData, setFormData] = useState(FORM);
  const { handleUpdate } = useThemeCrud({ getFormData: () => formData, fetchItems: noop });
  return (
    <ThemeList
      {...IDLE_FORM_PROPS}
      items={[THEME]}
      editingId={5}
      formData={formData}
      setFormData={setFormData}
      onDragEnd={noop}
      onEdit={noop}
      onDelete={noop}
      onSetDefault={noop}
      onSave={(id) => handleUpdate(id!, noop)}
    />
  );
}

const save = (label: 'save' | 'create') => fireEvent.click(screen.getByText(label));

describe('ThemesPage default goal', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/themes');
    list.mockReset();
    list.mockResolvedValue([
      { id: 3, name: 'Goal three' },
      { id: 4, name: 'Goal four' },
    ]);
    fetchMock = vi.fn((url: string) => {
      if (url.endsWith('/categories')) return Promise.resolve(reply([CATEGORY]));
      if (url.endsWith('/themes')) return Promise.resolve(reply([THEME]));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the goal field below the priority field on the create form', async () => {
    render(
      <ThemeForm
        {...IDLE_FORM_PROPS}
        isEdit={false}
        editingId={null}
        formData={FORM}
        setFormData={noop}
        onSave={noop}
      />,
    );
    const priority = screen.getByLabelText('autoRunPriorityLabel');
    const goal = await goalSelect();
    expect(priority.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('belongsToCategory')).toBeTruthy();
  });

  it('sends the chosen goal as projectId on PATCH', async () => {
    render(<EditingList />);
    await chooseGoal('4');
    save('save');
    expect((await sentBody('PATCH')).projectId).toBe(4);
  });

  it('sends the chosen goal as projectId on POST', async () => {
    await openCreateForm();
    await chooseGoal('4');
    save('create');
    expect((await sentBody('POST')).projectId).toBe(4);
  });

  it('sends projectId null on POST when no goal is chosen', async () => {
    await openCreateForm();
    await goalSelect();
    save('create');
    expect(await sentBody('POST')).toHaveProperty('projectId', null);
  });

  it('sends the chosen goal from the page edit button on PATCH', async () => {
    await openEditFormFromList();
    await chooseGoal('4');
    save('save');
    expect((await sentBody('PATCH')).projectId).toBe(4);
  });

  it('sends projectId null on PATCH when the goal is removed', async () => {
    await openEditFormFromList();
    await chooseGoal('');
    save('save');
    expect(await sentBody('PATCH')).toHaveProperty('projectId', null);
  });

  it('keeps the theme goal when only the name is edited', async () => {
    window.history.replaceState(null, '', '/themes?edit=5');
    render(<ThemesPage />);
    const goal = await goalSelect();
    await waitFor(() => expect(goal.value).toBe('3'));
    fireEvent.change(screen.getByLabelText('themeName'), { target: { value: 'Renamed' } });
    save('save');
    const body = await sentBody('PATCH');
    expect(body.name).toBe('Renamed');
    expect(body.projectId).toBe(3);
  });

  it('saves the current goal when the goal list fails to load', async () => {
    list.mockRejectedValue(new Error('boom'));
    await openEditFormFromList();
    const goal = await goalSelect();
    await screen.findByText('defaultGoalFetchFailedReason');
    expect(goal.disabled).toBe(true);
    save('save');
    expect((await sentBody('PATCH')).projectId).toBe(3);
  });
});
