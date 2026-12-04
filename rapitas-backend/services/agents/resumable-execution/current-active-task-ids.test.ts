import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';

const mockPrisma = {
  agentExecution: {
    findMany: mock(() => Promise.resolve([])),
  },
};

// Mutable observations of each source, reset by the diagnostics tests.
let workerInfos: Array<{ executionId: number; startedAt?: string }> = [];
let mainInfos: Array<{ executionId: number; startedAt?: Date }> = [
  { executionId: 2 },
  { executionId: 3 },
];
let runnerRegistrations: Array<{ taskId: number; startedAt: Date }> = [];

const mockOrchestrator: {
  getActiveExecutionIdsAsync: () => Promise<number[]>;
  getActiveExecutions: () => never[];
  getActiveExecutionInfosAsync?: () => Promise<typeof workerInfos>;
} = {
  getActiveExecutionIdsAsync: mock(() => Promise.resolve([1, 2])),
  getActiveExecutions: mock(() => []),
  getActiveExecutionInfosAsync: () => Promise.resolve(workerInfos),
};

mock.module('../../../config/database', () => ({ prisma: mockPrisma }));
mock.module('../../core/orchestrator-instance', () => ({ orchestrator: mockOrchestrator }));
mock.module('../agent-orchestrator', () => ({
  AgentOrchestrator: {
    getInstance: () => ({ getActiveAgentInfos: () => mainInfos }),
  },
}));

// Task ids the workflow runner has registered (restart observation, task 1562).
let runnerTaskIds: number[] = [];
mock.module('../../workflow/workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      getActiveTaskIds: () => runnerTaskIds,
      getActiveRegistrations: () => runnerRegistrations,
    }),
  },
}));

const {
  getCurrentActiveExecutionIds,
  getLiveTaskIdsForActiveExecutions,
  getActiveExecutionDiagnostics,
} = await import('./current-active-task-ids');
const { registerExecution, resetExecutionLedger } =
  await import('../../scheduling/auto-restart-merged-code/execution-ledger');

describe('getCurrentActiveExecutionIds', () => {
  it('台帳だけに登録された直接advanceも再起動判定に含める', async () => {
    runnerTaskIds = [];
    mockPrisma.agentExecution.findMany = mock(() => Promise.resolve([]));
    const release = registerExecution(72);
    try {
      expect(await getCurrentActiveExecutionIds()).toEqual([1, 2, 3, -72]);
    } finally {
      release();
    }
  });

  it('DB・runner・台帳が同じ実行を観測しても重複させない', async () => {
    runnerTaskIds = [72];
    mockPrisma.agentExecution.findMany = mock(() =>
      Promise.resolve([{ session: { config: { task: { id: 72 } } } }]),
    );
    const release = registerExecution(72);
    try {
      expect(await getCurrentActiveExecutionIds()).toEqual([1, 2, 3]);
    } finally {
      release();
      runnerTaskIds = [];
    }
  });
  it('unions worker and main-orchestrator active execution IDs without duplicates', async () => {
    const ids = await getCurrentActiveExecutionIds();
    expect(new Set(ids)).toEqual(new Set([1, 2, 3]));
  });
});

describe('getCurrentActiveExecutionIds — runner registrations', () => {
  it('an item registered by the runner before its agent has an execution row is observed', async () => {
    runnerTaskIds = [70];
    mockPrisma.agentExecution.findMany = mock(() => Promise.resolve([]));
    const ids = await getCurrentActiveExecutionIds();
    expect(ids.length).toBe(4); // 1, 2, 3 + one runner-only entry
    expect(ids.filter((id) => id < 0)).toEqual([-70]);
  });

  it('a task covered by both the runner and a live execution is observed once', async () => {
    runnerTaskIds = [70, 70];
    mockPrisma.agentExecution.findMany = mock(() =>
      Promise.resolve([{ session: { config: { task: { id: 70 } } } }]),
    );
    const ids = await getCurrentActiveExecutionIds();
    expect(ids.filter((id) => id < 0)).toEqual([]);
    expect(new Set(ids)).toEqual(new Set([1, 2, 3]));
  });

  it('a runner-only task registered twice is observed once', async () => {
    runnerTaskIds = [71, 71];
    mockPrisma.agentExecution.findMany = mock(() => Promise.resolve([]));
    const ids = await getCurrentActiveExecutionIds();
    expect(ids.filter((id) => id < 0)).toEqual([-71]);
  });

  it('adds nothing when the runner has no registrations', async () => {
    runnerTaskIds = [];
    const ids = await getCurrentActiveExecutionIds();
    expect(new Set(ids)).toEqual(new Set([1, 2, 3]));
  });
});

describe('getLiveTaskIdsForActiveExecutions', () => {
  it('returns an empty set without querying the DB when given no active IDs', async () => {
    mockPrisma.agentExecution.findMany.mockClear();
    const result = await getLiveTaskIdsForActiveExecutions([]);
    expect(result).toEqual(new Set());
    expect(mockPrisma.agentExecution.findMany).not.toHaveBeenCalled();
  });

  it('queries running/waiting_for_input executions restricted to the given IDs', async () => {
    mockPrisma.agentExecution.findMany.mockClear();
    mockPrisma.agentExecution.findMany = mock(() =>
      Promise.resolve([
        { session: { config: { task: { id: 42 } } } },
        { session: { config: { task: { id: 42 } } } },
      ]),
    );
    const result = await getLiveTaskIdsForActiveExecutions([10, 11]);
    expect(result).toEqual(new Set([42]));
    const callArgs = mockPrisma.agentExecution.findMany.mock.calls[0][0];
    expect(callArgs.where.id.in).toEqual([10, 11]);
    expect(callArgs.where.status.in).toEqual(['running', 'waiting_for_input']);
  });

  it('ignores rows whose task ID cannot be resolved', async () => {
    mockPrisma.agentExecution.findMany = mock(() =>
      Promise.resolve([{ session: { config: { task: null } } }]),
    );
    const result = await getLiveTaskIdsForActiveExecutions([99]);
    expect(result).toEqual(new Set());
  });
});

describe('getActiveExecutionDiagnostics', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 4, minute));
  const iso = (minute: number) => at(minute).toISOString();
  const entriesOf = async () => (await getActiveExecutionDiagnostics()).entries;

  beforeEach(() => {
    workerInfos = [];
    mainInfos = [];
    runnerRegistrations = [];
    runnerTaskIds = [];
    resetExecutionLedger();
    mockPrisma.agentExecution.findMany = mock(() => Promise.resolve([]));
  });

  afterAll(() => {
    mainInfos = [{ executionId: 2 }, { executionId: 3 }];
    runnerTaskIds = [];
    resetExecutionLedger();
  });

  it('returns no entries, without querying the DB, when nothing is registered', async () => {
    const snapshot = await getActiveExecutionDiagnostics();
    expect(snapshot.entries).toEqual([]);
    expect(Number.isNaN(Date.parse(snapshot.collectedAt))).toBe(false);
    expect(mockPrisma.agentExecution.findMany).not.toHaveBeenCalled();
  });

  const ledgerAt = Date.now() - 1000;
  it.each([
    {
      source: 'worker',
      id: 11,
      registeredAt: iso(1),
      arrange: () => (workerInfos = [{ executionId: 11, startedAt: iso(1) }]),
    },
    {
      source: 'orchestrator',
      id: 12,
      registeredAt: iso(2),
      arrange: () => (mainInfos = [{ executionId: 12, startedAt: at(2) }]),
    },
    {
      source: 'runner',
      id: -70,
      registeredAt: iso(3),
      arrange: () => (runnerRegistrations = [{ taskId: 70, startedAt: at(3) }]),
    },
    {
      source: 'ledger',
      id: -71,
      registeredAt: new Date(ledgerAt).toISOString(),
      arrange: () => registerExecution(71, ledgerAt),
    },
  ])('reports an id held only by $source with its time', async (c) => {
    c.arrange();
    expect(await entriesOf()).toEqual([
      { id: c.id, sources: [{ source: c.source, registeredAt: c.registeredAt }] },
    ]);
  });

  it('lists both sources of an execution seen by worker and orchestrator once', async () => {
    workerInfos = [{ executionId: 2, startedAt: iso(1) }];
    mainInfos = [{ executionId: 2, startedAt: at(2) }];
    expect(await entriesOf()).toEqual([
      {
        id: 2,
        sources: [
          { source: 'worker', registeredAt: iso(1) },
          { source: 'orchestrator', registeredAt: iso(2) },
        ],
      },
    ]);
  });

  it('lists both sources of a task held by runner and ledger once', async () => {
    const registeredAt = Date.now() - 1000;
    runnerRegistrations = [{ taskId: 72, startedAt: at(3) }];
    registerExecution(72, registeredAt);
    expect(await entriesOf()).toEqual([
      {
        id: -72,
        sources: [
          { source: 'runner', registeredAt: iso(3) },
          { source: 'ledger', registeredAt: new Date(registeredAt).toISOString() },
        ],
      },
    ]);
  });

  it('omits registrations of a task that a counted execution covers', async () => {
    workerInfos = [{ executionId: 5, startedAt: iso(1) }];
    runnerRegistrations = [{ taskId: 70, startedAt: at(3) }];
    registerExecution(70);
    mockPrisma.agentExecution.findMany = mock(() =>
      Promise.resolve([{ session: { config: { task: { id: 70 } } } }]),
    );
    expect((await entriesOf()).map((e) => e.id)).toEqual([5]);
  });

  it('keeps the oldest time when one source registered the same id twice', async () => {
    const older = Date.now() - 60_000;
    registerExecution(73, older + 30_000);
    registerExecution(73, older);
    registerExecution(73, older + 10_000);
    runnerRegistrations = [
      { taskId: 73, startedAt: at(9) },
      { taskId: 73, startedAt: at(4) },
    ];
    expect(await entriesOf()).toEqual([
      {
        id: -73,
        sources: [
          { source: 'runner', registeredAt: iso(4) },
          { source: 'ledger', registeredAt: new Date(older).toISOString() },
        ],
      },
    ]);
  });

  it('keeps the id with a null time when the start time is missing or invalid', async () => {
    workerInfos = [{ executionId: 8 }, { executionId: 9, startedAt: 'not-a-date' }];
    runnerRegistrations = [{ taskId: 74, startedAt: new Date(Number.NaN) }];
    expect(await entriesOf()).toEqual([
      { id: 8, sources: [{ source: 'worker', registeredAt: null }] },
      { id: 9, sources: [{ source: 'worker', registeredAt: null }] },
      { id: -74, sources: [{ source: 'runner', registeredAt: null }] },
    ]);
  });

  it('lists the same ids in the same order as the counted ids', async () => {
    workerInfos = [{ executionId: 1 }, { executionId: 2 }];
    mainInfos = [{ executionId: 2 }, { executionId: 3 }];
    runnerTaskIds = [75];
    runnerRegistrations = [{ taskId: 75, startedAt: at(3) }];
    registerExecution(76);
    const counted = await getCurrentActiveExecutionIds();
    expect(counted).toEqual([1, 2, 3, -75, -76]);
    expect((await entriesOf()).map((e) => e.id)).toEqual(counted);
  });

  it('rejects when the worker cannot be read, so it is not reported as zero', async () => {
    const original = mockOrchestrator.getActiveExecutionInfosAsync;
    mockOrchestrator.getActiveExecutionInfosAsync = () =>
      Promise.reject(new Error('Worker not ready'));
    try {
      await expect(getActiveExecutionDiagnostics()).rejects.toThrow('Worker not ready');
      mockOrchestrator.getActiveExecutionInfosAsync = undefined;
      await expect(getActiveExecutionDiagnostics()).rejects.toThrow();
    } finally {
      mockOrchestrator.getActiveExecutionInfosAsync = original;
    }
  });

  it('rejects when the coverage query fails', async () => {
    workerInfos = [{ executionId: 1 }];
    registerExecution(77);
    mockPrisma.agentExecution.findMany = mock(() => Promise.reject(new Error('Socket timeout')));
    await expect(getActiveExecutionDiagnostics()).rejects.toThrow('Socket timeout');
  });
});
