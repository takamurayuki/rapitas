/**
 * OperationConfirmCard.test (task 1604)
 *
 * Adding a dependency, freeing a slot and stopping a task from the chat:
 * nothing runs before the press; the dependency keeps what is there; the
 * stop shows what is lost and waits for the tick box.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, configure } from '@testing-library/react';

// NOTE: under the self-verification load a single test here took 1.5-3.4 s
// (run 0a5eb001), past testing-library's 1 s default wait, and the file
// failed with no assertion wrong (task 1604, verify R8). The waits only wait
// longer; what they wait for is unchanged.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));

import { OperationConfirmCard } from '../OperationConfirmCard';
import { mergeDependencies } from '../useOperationConfirm';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}
let calls: Call[] = [];
let draft: unknown;
let current: number[] = [];
let actStatus = 200;
let actBody: unknown = {};

beforeEach(() => {
  calls = [];
  current = [5];
  actStatus = 200;
  actBody = {};
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (String(url).includes('/assistant/operate-draft')) {
      return { ok: true, status: 200, json: async () => ({ draft }) } as Response;
    }
    if ((init?.method ?? 'GET') === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ prerequisites: current.map((id) => ({ id })) }),
      } as Response;
    }
    return { ok: actStatus < 400, status: actStatus, json: async () => actBody } as Response;
  });
});
afterEach(() => vi.unstubAllGlobals());

const acts = () => calls.filter((c) => !c.url.includes('/assistant/') && c.method !== 'GET');
const button = () => screen.getByText('rapiSupervisor.operate.confirm') as HTMLButtonElement;

describe('mergeDependencies', () => {
  it('keeps what is there and adds the rest once', () => {
    expect(mergeDependencies([5], [7])).toEqual([5, 7]);
    expect(mergeDependencies([5, 7], [7])).toEqual([5, 7]);
    expect(mergeDependencies([], [])).toEqual([]);
  });
});

describe('OperationConfirmCard', () => {
  it('dependency: re-reads the current set and PUTs it merged, only on the press', async () => {
    draft = {
      kind: 'dependency',
      taskId: 1600,
      title: 't',
      current: [{ id: 5, title: 'x', status: 'done' }],
      adding: [{ id: 7, title: 'y', status: 'todo' }],
      missing: [],
    };
    // Someone else added 6 after the card was drawn; the PUT must keep it.
    current = [5, 6];
    render(<OperationConfirmCard handedOver="1600 を 7 に依存させて" />);
    await waitFor(() => expect(button().disabled).toBe(false));
    expect(acts()).toHaveLength(0);
    fireEvent.click(button());
    await waitFor(() => expect(acts()).toHaveLength(1));
    expect(acts()[0]).toMatchObject({
      url: expect.stringContaining('/tasks/1600/dependencies'),
      method: 'PUT',
    });
    expect(acts()[0].body).toEqual({ dependsOn: [5, 6, 7] });
  });

  it('free-slot: posts the release with the human header and explains a 409', async () => {
    draft = {
      kind: 'free-slot',
      taskId: 1601,
      title: 't',
      holds: ['停止中: budget'],
      queued: true,
    };
    actStatus = 409;
    actBody = { success: false, error: 'execution_in_flight' };
    render(<OperationConfirmCard handedOver="1601 の枠を空けて" />);
    await waitFor(() => expect(button().disabled).toBe(false));
    expect(screen.getByText('rapiSupervisor.operate.freeSlot.caution')).toBeTruthy();
    fireEvent.click(button());
    await waitFor(() => expect(acts()).toHaveLength(1));
    expect(acts()[0].url).toContain('/workflow/tasks/1601/release-queue-slot');
    expect(acts()[0].headers['X-Rapitas-Source']).toBe('ui');
    await waitFor(() =>
      expect(screen.getByText('rapiSupervisor.operate.freeSlot.inFlight')).toBeTruthy(),
    );
  });

  it('stop: lists what is lost and stays disabled until the tick box', async () => {
    draft = {
      kind: 'stop',
      taskId: 1600,
      title: 't',
      status: 'in-progress',
      losses: ['uncommittedChanges', 'worktree', 'statusToTodo', 'queueItems', 'themeAutoRun'],
    };
    render(<OperationConfirmCard handedOver="1600 を止めて" />);
    await waitFor(() => expect(screen.getByTestId('stop-losses')).toBeTruthy());
    expect(screen.getByText('rapiSupervisor.operate.stop.loss.uncommittedChanges')).toBeTruthy();
    expect(screen.getByText('rapiSupervisor.operate.stop.loss.worktree')).toBeTruthy();
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    expect(acts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button());
    await waitFor(() => expect(acts()).toHaveLength(1));
    expect(acts()[0].url).toContain('/tasks/1600/stop-execution');
    expect(acts()[0].headers['X-Rapitas-Source']).toBe('ui');
  });

  it('a sentence without a task number asks for one and offers no button', async () => {
    draft = { kind: 'needsTask', operation: 'stop' };
    render(<OperationConfirmCard handedOver="止めて" />);
    await waitFor(() => expect(screen.getByText('rapiSupervisor.operate.needsTask')).toBeTruthy());
    expect(screen.queryByText('rapiSupervisor.operate.confirm')).toBeNull();
  });
});
