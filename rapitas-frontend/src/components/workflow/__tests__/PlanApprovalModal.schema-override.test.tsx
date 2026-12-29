/**
 * PlanApprovalModal.schema-override.test
 *
 * A plan that changes the database schema must be approvable from the dialog:
 * the target files and a reason field are shown, and the approval carries the
 * override only with a reason the user typed (task 2282).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import PlanApprovalModal from '../PlanApprovalModal';
import TaskDetailModals from '@/app/tasks/[id]/components/TaskDetailModals';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

// The page's other dialogs are unrelated to plan approval.
vi.mock('@/feature/developer-mode/components/DeveloperModeConfig', () => ({
  DeveloperModeConfigModal: () => null,
}));
vi.mock('@/feature/tasks/components/dialog/SaveAsTemplateDialog', () => ({ default: () => null }));
vi.mock('@/components/ui/toast/ToastContainer', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

const FILES = [
  'rapitas-backend/prisma/schema/task.prisma',
  'rapitas-backend/prisma/schema/goal.prisma',
];
const REASON = 'planApprovalModal.schemaGuard.reasonLabel';
const APPROVE = 'planApprovalModal.approve';

type Reply = { ok: boolean; json: () => Promise<unknown> };
const reply = (body: unknown, ok = true): Reply => ({ ok, json: async () => body });
const targets = (schemaPaths: string[]) => reply({ success: true, schemaPaths });

interface Init {
  method?: string;
  body?: string;
}

/** Stubs fetch: GETs take the queued replies in order, POSTs get `post`. */
function stubFetch(gets: Array<Reply | Promise<Reply>>, post?: Reply | Promise<Reply>) {
  const fetchMock = vi.fn((_url: string, init?: Init) => {
    if (init?.method === 'POST') {
      return Promise.resolve(post ?? reply({ success: true, workflowStatus: 'plan_approved' }));
    }
    return Promise.resolve(gets.length > 1 ? gets.shift()! : gets[0]);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof stubFetch>) =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const sentBody = (fetchMock: ReturnType<typeof stubFetch>) =>
  JSON.parse(posts(fetchMock)[0][1]!.body!);

function modal(lastModified: string | null = '2026-12-24T00:00:00Z', isOpen = true) {
  return (
    <PlanApprovalModal
      isOpen={isOpen}
      onClose={() => {}}
      taskId={2282}
      planFile={{ exists: true, content: '# plan', lastModified } as never}
    />
  );
}

const approveButton = () => screen.getByRole('button', { name: APPROVE });
const waitEnabled = () => waitFor(() => expect(approveButton()).toBeEnabled());
const type = (value: string) =>
  fireEvent.change(screen.getByLabelText(REASON), { target: { value } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('PlanApprovalModal — schema override', () => {
  it('対象が無い計画は override を付けない', async () => {
    const fetchMock = stubFetch([targets([])]);
    render(modal());
    await waitEnabled();
    expect(screen.queryByLabelText(REASON)).toBeNull();
    fireEvent.click(approveButton());
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(sentBody(fetchMock)).toEqual({ approved: true });
  });

  it('shows the target files and the reason field (scene 2)', async () => {
    stubFetch([targets(FILES)]);
    render(modal());
    for (const file of FILES) expect(await screen.findByText(file)).toBeInTheDocument();
    expect(screen.getByLabelText(REASON)).toHaveValue('');
  });

  it('理由が空白だけなら送れない', async () => {
    const fetchMock = stubFetch([targets(FILES)]);
    render(modal());
    await screen.findByLabelText(REASON);
    for (const value of ['', '   ', '\u3000\u3000', ' \n\u3000']) {
      type(value);
      expect(approveButton()).toBeDisabled();
      fireEvent.click(approveButton());
    }
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it('sends the override with the typed reason (scene 4)', async () => {
    const fetchMock = stubFetch([targets(FILES)]);
    render(modal());
    await screen.findByLabelText(REASON);
    type('列を足すため');
    fireEvent.click(approveButton());
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0][0]).toBe('http://test:3001/workflow/tasks/2282/approve-plan');
    expect(sentBody(fetchMock).overrideForbiddenChange).toBe(true);
    expect(sentBody(fetchMock).overrideReason).toBe('列を足すため');
  });

  it('1文字の理由で送れる', async () => {
    const fetchMock = stubFetch([targets(FILES)]);
    render(modal());
    await screen.findByLabelText(REASON);
    type('a');
    fireEvent.click(approveButton());
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(sentBody(fetchMock).overrideReason).toBe('a');
  });

  it('入力した理由をそのまま送る', async () => {
    const fetchMock = stubFetch([targets(FILES)]);
    render(modal());
    await screen.findByLabelText(REASON);
    const text = ' 列を追加。"引用" <tag> & %\n2行目 ';
    type(text);
    fireEvent.click(approveButton());
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(sentBody(fetchMock).overrideReason).toBe(text);
  });

  it('却下は override を送らない (scene 5)', async () => {
    const fetchMock = stubFetch([targets(FILES)]);
    render(modal());
    await screen.findByLabelText(REASON);
    type('承認向けの理由');
    fireEvent.click(screen.getByRole('button', { name: 'planApprovalModal.reject' }));
    fireEvent.change(screen.getByLabelText('planApprovalModal.rejectReasonLabel'), {
      target: { value: '直してほしい' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'planApprovalModal.rejectExecute' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(sentBody(fetchMock)).toEqual({ approved: false, reason: '直してほしい' });
  });

  it('対象を取れなくても却下できる', async () => {
    const fetchMock = stubFetch([reply({}, false)]);
    render(modal());
    await screen.findByText('planApprovalModal.schemaGuard.fetchFailed');
    fireEvent.click(screen.getByRole('button', { name: 'planApprovalModal.reject' }));
    fireEvent.change(screen.getByLabelText('planApprovalModal.rejectReasonLabel'), {
      target: { value: '却下' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'planApprovalModal.rejectExecute' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(sentBody(fetchMock)).toEqual({ approved: false, reason: '却下' });
  });

  it('送信中はもう一度押せない', async () => {
    const fetchMock = stubFetch([targets(FILES)], new Promise<Reply>(() => {}));
    render(modal());
    await screen.findByLabelText(REASON);
    type('理由');
    fireEvent.click(approveButton());
    fireEvent.click(approveButton());
    expect(approveButton()).toBeDisabled();
    expect(posts(fetchMock)).toHaveLength(1);
  });

  it('取得に失敗したら再試行で回復する', async () => {
    stubFetch([reply({}, false), reply({ success: true, schemaPaths: 'x' }), targets(FILES)]);
    render(modal());
    for (let i = 0; i < 2; i++) {
      await screen.findByText('planApprovalModal.schemaGuard.fetchFailed');
      expect(approveButton()).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    }
    expect(await screen.findByText(FILES[0])).toBeInTheDocument();
  });

  it('応答が無ければ失敗にする', async () => {
    vi.useFakeTimers();
    stubFetch([new Promise<Reply>(() => {})]);
    render(modal());
    expect(screen.getByText('planApprovalModal.schemaGuard.loading')).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByText('planApprovalModal.schemaGuard.fetchFailed')).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
  });

  it('計画の版が変わると取り直すまで承認できない', async () => {
    const fetchMock = stubFetch([targets(FILES), new Promise<Reply>(() => {})]);
    const view = render(modal('v1'));
    await screen.findByLabelText(REASON);
    type('古い計画向け');
    view.rerender(modal('v2'));
    expect(approveButton()).toBeDisabled();
    expect(screen.queryByText(FILES[0])).toBeNull();
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it('遅れて届いた古い応答は使わない', async () => {
    let resolveOld: (r: Reply) => void = () => {};
    const old = new Promise<Reply>((r) => {
      resolveOld = r;
    });
    stubFetch([old, targets(FILES)]);
    const view = render(modal('v1'));
    view.rerender(modal('v2'));
    await screen.findByLabelText(REASON);
    await act(async () => resolveOld(targets([])));
    expect(screen.getByText(FILES[0])).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
  });

  it('閉じて開き直すと理由は空', async () => {
    stubFetch([targets(FILES)]);
    const view = render(modal());
    await screen.findByLabelText(REASON);
    type('理由');
    view.rerender(modal(undefined, false));
    view.rerender(modal());
    expect(await screen.findByLabelText(REASON)).toHaveValue('');
  });

  it('拒否されたら対象を取り直す', async () => {
    const fetchMock = stubFetch(
      [targets([]), targets(FILES)],
      reply({ error: 'スキーマ変更を含みます' }, false),
    );
    render(modal());
    await waitEnabled();
    fireEvent.click(approveButton());
    expect(await screen.findByText(FILES[0])).toBeInTheDocument();
    expect(screen.getByText('スキーマ変更を含みます')).toBeInTheDocument();
    expect(posts(fetchMock)).toHaveLength(1);
  });
});

describe('TaskDetailModals — plan approval entry', () => {
  it('approves a schema-changing plan with the typed reason from the task page', async () => {
    const fetchMock = stubFetch([targets(FILES)]);
    const pageProps = {
      taskId: 2282,
      showPlanApprovalModal: true,
      onClosePlanApprovalModal: () => {},
      planFile: { exists: true, content: '# plan', lastModified: 'v1' },
      onApprovalComplete: vi.fn(),
    } as unknown as React.ComponentProps<typeof TaskDetailModals>;
    render(<TaskDetailModals {...pageProps} />);
    await screen.findByText(FILES[0]);
    type('列を足すため');
    fireEvent.click(approveButton());
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(sentBody(fetchMock).overrideForbiddenChange).toBe(true);
    expect(sentBody(fetchMock).overrideReason).toBe('列を足すため');
  });
});

describe('PlanApprovalModal — malformed target responses', () => {
  it.each([
    { success: false, schemaPaths: [] },
    { schemaPaths: [] },
    { success: null, schemaPaths: [] },
    { success: 'false', schemaPaths: [] },
    { success: false, schemaPaths: ['prisma/schema/a.prisma'] },
  ])('treats %j as a failed read and sends nothing', async (body) => {
    const fetchMock = stubFetch([reply(body)]);
    render(modal());
    await screen.findByText('planApprovalModal.schemaGuard.fetchFailed');
    expect(approveButton()).toBeDisabled();
    fireEvent.click(approveButton());
    expect(posts(fetchMock)).toHaveLength(0);
  });
});

describe('PlanApprovalModal — reason after the targets are read again', () => {
  const A = 'prisma/schema/a.prisma';
  const B = 'prisma/schema/b.prisma';
  const refusal = () => reply({ error: 'refused' }, false);

  async function refusedApproval(
    gets: Array<Reply>,
    lastModified?: string | null,
  ): Promise<ReturnType<typeof stubFetch>> {
    const fetchMock = stubFetch(gets, refusal());
    render(modal(lastModified));
    await screen.findByText(A);
    type('a.prisma 向けの理由');
    fireEvent.click(approveButton());
    return fetchMock;
  }

  const expectEmptyReason = () => {
    expect(screen.getByLabelText(REASON)).toHaveValue('');
    expect(approveButton()).toBeDisabled();
  };

  it.each([
    { change: 'replaced', next: [B], version: undefined },
    { change: 'extended', next: [A, B], version: undefined },
    { change: 'replaced without a plan version', next: [B], version: null },
  ])('clears the reason when the targets are $change', async ({ next, version }) => {
    await refusedApproval([targets([A]), targets(next)], version);
    await screen.findByText(B);
    expectEmptyReason();
  });

  it('clears the reason when a manual retry returns other targets', async () => {
    await refusedApproval([targets([A]), reply({}, false), targets([B])]);
    await screen.findByText('planApprovalModal.schemaGuard.fetchFailed');
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await screen.findByText(B);
    expectEmptyReason();
  });

  it('keeps the reason when the same targets come back in another order', async () => {
    const fetchMock = await refusedApproval([targets([A, B]), targets([B, A])]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await waitEnabled();
    expect(screen.getByLabelText(REASON)).toHaveValue('a.prisma 向けの理由');
  });
});

describe('PlanApprovalModal — plan revised without a new timestamp', () => {
  const A = 'prisma/schema/a.prisma';
  const B = 'prisma/schema/b.prisma';
  const revised = (content: string, lastModified?: string | null) => (
    <PlanApprovalModal
      isOpen
      onClose={() => {}}
      taskId={2282}
      planFile={{ exists: true, content, lastModified } as never}
    />
  );

  it.each([
    { change: 'a.prisma to b.prisma', at: null, before: [A], after: [B] },
    { change: 'one target to two', at: null, before: [A], after: [A, B] },
    { change: 'same target, other change', at: undefined, before: [A], after: [A] },
    { change: 'ordinary to schema plan', at: null, before: [], after: [A] },
    { change: 'schema to ordinary plan', at: null, before: [A], after: [] },
    { change: 'same timestamp, other text', at: '2026-12-24', before: [A], after: [A] },
  ])('reads again and drops the reason: $change', async ({ at, before, after }) => {
    const fetchMock = stubFetch([targets(before), targets(after)]);
    const view = render(revised('# v1', at));
    if (before.length > 0) {
      await screen.findByLabelText(REASON);
      type('改訂前の理由');
    } else {
      await waitEnabled();
    }

    view.rerender(revised('# v2', at));
    expect(approveButton()).toBeDisabled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    if (after.length > 0) {
      expect(await screen.findByLabelText(REASON)).toHaveValue('');
      expect(approveButton()).toBeDisabled();
      expect(posts(fetchMock)).toHaveLength(0);
    } else {
      await waitEnabled();
      expect(screen.queryByLabelText(REASON)).toBeNull();
      fireEvent.click(approveButton());
      await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(sentBody(fetchMock)).toEqual({ approved: true });
    }
  });

  it('keeps the reason when the same plan is handed over again', async () => {
    const fetchMock = stubFetch([targets([A])]);
    const view = render(revised('# v1', null));
    await screen.findByLabelText(REASON);
    type('理由');
    view.rerender(revised('# v1', null));
    expect(screen.getByLabelText(REASON)).toHaveValue('理由');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
