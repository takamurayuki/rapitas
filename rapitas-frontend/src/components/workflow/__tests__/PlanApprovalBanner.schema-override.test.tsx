/**
 * PlanApprovalBanner.schema-override.test
 *
 * For a plan that changes the database schema the banner must not approve on
 * click: it opens the dialog, where the files and a reason are confirmed
 * (task 2282, mock 3).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PlanApprovalBanner } from '../WorkflowBanners';
import PlanApprovalModal from '../PlanApprovalModal';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const FILES = [
  'rapitas-backend/prisma/schema/task.prisma',
  'rapitas-backend/prisma/schema/goal.prisma',
];
const REASON = 'planApprovalModal.schemaGuard.reasonLabel';

interface Init {
  method?: string;
  body?: string;
}

function stubFetch(schemaPaths: string[], getOk = true) {
  const fetchMock = vi.fn(async (_url: string, init?: Init) =>
    init?.method === 'POST'
      ? { ok: true, json: async () => ({ success: true, workflowStatus: 'plan_approved' }) }
      : { ok: getOk, json: async () => ({ success: true, schemaPaths }) },
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof stubFetch>) =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

/** The banner and the dialog wired the way the task page wires them. */
function Page() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <PlanApprovalBanner
        taskId={2282}
        plan={{ content: '# plan', lastModified: 'v1' }}
        onOpenApproval={() => setOpen(true)}
        onApproved={() => {}}
      />
      <PlanApprovalModal
        isOpen={open}
        onClose={() => setOpen(false)}
        taskId={2282}
        planFile={{ exists: true, content: '# plan', lastModified: 'v1' } as never}
      />
    </>
  );
}

const openDialog = async () =>
  fireEvent.click(await screen.findByRole('button', { name: 'openApprovalDialog' }));

afterEach(() => vi.unstubAllGlobals());

describe('PlanApprovalBanner — schema override', () => {
  it('approves at once when nothing needs the override (scene 1)', async () => {
    const fetchMock = stubFetch([]);
    render(<Page />);
    const button = screen.getByRole('button', { name: 'approvePlan' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(JSON.parse(posts(fetchMock)[0][1]!.body!)).toEqual({ approved: true });
  });

  it('opens the dialog with the target files and sends nothing (scene 2)', async () => {
    const fetchMock = stubFetch(FILES);
    render(<Page />);
    await openDialog();
    for (const file of FILES) expect(await screen.findByText(file)).toBeInTheDocument();
    expect(screen.getByLabelText(REASON)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'approvePlan' })).toBeNull();
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it('cannot send without a reason (scene 3)', async () => {
    const fetchMock = stubFetch(FILES);
    render(<Page />);
    await openDialog();
    await screen.findByLabelText(REASON);
    const approve = screen.getByRole('button', { name: 'planApprovalModal.approve' });
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it('sends the override with the typed reason (scene 4)', async () => {
    const fetchMock = stubFetch(FILES);
    render(<Page />);
    await openDialog();
    fireEvent.change(await screen.findByLabelText(REASON), { target: { value: '列を足すため' } });
    fireEvent.click(screen.getByRole('button', { name: 'planApprovalModal.approve' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    const body = JSON.parse(posts(fetchMock)[0][1]!.body!);
    expect(body.overrideForbiddenChange).toBe(true);
    expect(body.overrideReason).toBe('列を足すため');
  });

  it('disables approval and offers a retry when the targets cannot be read', async () => {
    const fetchMock = stubFetch([], false);
    render(<Page />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'planApprovalModal.schemaGuard.fetchFailed',
    );
    expect(screen.getByRole('button', { name: 'approvePlan' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
