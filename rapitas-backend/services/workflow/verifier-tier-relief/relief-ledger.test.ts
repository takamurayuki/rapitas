/**
 * relief-ledger テスト
 *
 * task 1589 の計画の表 C を固定する。格が下で進めた回と保留した回、その後に
 * 見つかった問題（差分レビュー・CI・要件の見直し・完了後の懸念・進めた後の
 * ブロック）を数え、日次レポートの本文（AI 整形なし）に出す。standard の合格が
 * 30件を超えたとき（31件目）に、格ごとの割合を1回だけ通知する。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

type Row = Record<string, unknown>;
let verdictRows: Array<{ id?: number; payload: string; createdAt: Date }> = [];
let transitionRows: Row[] = [];
let gateRows: Array<{ payload: string; createdAt: Date }> = [];
let concernRows: Row[] = [];
let taskRows: Row[] = [];
let notifiedEvent: { id: number } | null = null;
mock.module('../../../config/database', () => ({
  prisma: {
    timelineEvent: {
      // Honors the id cursor and page size the way the DB does (task 1589 R3).
      findMany: async (a: { where: { eventType: string; id?: { gt: number } }; take?: number }) =>
        a.where.eventType === 'verifier_tier_verdict'
          ? verdictRows
              .filter((r) => r.id === undefined || r.id > (a.where.id?.gt ?? 0))
              .slice(0, a.take ?? Infinity)
          : gateRows,
      findFirst: async () => notifiedEvent,
    },
    workflowTransition: { findMany: async () => transitionRows },
    knowledgeEntry: { findMany: async () => concernRows },
    task: { findMany: async () => taskRows },
    notification: { findFirst: async () => null },
  },
}));
const createNotification = mock(async (p: Record<string, unknown>) => ({ id: 9, ...p }));
mock.module('../../communication/notification-service', () => ({ createNotification }));
const appendEvent = mock(async (_e: Record<string, unknown>) => ({ id: 1 }));
mock.module('../../memory/timeline', () => ({ appendEvent }));

const { aggregateTierLedger, loadTierLedger } = await import('./relief-ledger');
const { notifyTierComparisonIfDue, TIER_COMPARISON_TITLE } = await import('./relief-notify');
const { buildDailyReportData, formatDailyReport } =
  await import('../../reporting/daily-report-core').then(async (core) => ({
    ...core,
    ...(await import('../../reporting/daily-report-format')),
  }));

const at = (min: number) => new Date(Date.UTC(2026, 10, 28, 0, min));
const verdict = (taskId: number, over: Row = {}, min = 0) => ({
  payload: {
    taskId,
    verifySha256: `sha-${taskId}`,
    verifierTier: 'standard',
    belowTier: true,
    relieved: true,
    proceeded: true,
    ...over,
  },
  createdAt: at(min),
});

beforeEach(() => {
  verdictRows = [];
  transitionRows = [];
  gateRows = [];
  concernRows = [];
  taskRows = [];
  notifiedEvent = null;
  createNotification.mockClear();
  appendEvent.mockClear();
});

describe('aggregateTierLedger', () => {
  test('進めた回2件（1件は後で ci_repair）と保留1件: 保留は分母に入らない', () => {
    const l = aggregateTierLedger(
      [verdict(1), verdict(2), verdict(3, { relieved: false, proceeded: false })],
      [{ taskId: 1, kind: 'ci', at: at(5) }],
    );
    expect(l.belowTierRelieved).toMatchObject({ proceeded: 2, withProblem: 1, rate: 0.5 });
    expect(l.belowTierRelieved.byKind.ci).toBe(1);
    expect(l.belowTierHeld).toBe(1);
    expect(l.byTier.standard.proceeded).toBe(2);
    expect(l.standardProceeded).toBe(2);
  });

  test('同じ (taskId, verifySha256) が2件あっても1件と数える', () => {
    const l = aggregateTierLedger([verdict(1, {}, 0), verdict(1, {}, 1)], []);
    expect(l.standardProceeded).toBe(1);
  });

  test('記録より前の問題は数えない', () => {
    const l = aggregateTierLedger([verdict(1, {}, 10)], [{ taskId: 1, kind: 'ci', at: at(5) }]);
    expect(l.belowTierRelieved.withProblem).toBe(0);
  });

  test('空なら全部0で、割合は null', () => {
    const l = aggregateTierLedger([], []);
    expect(l.belowTierRelieved).toMatchObject({ proceeded: 0, withProblem: 0, rate: null });
    expect(l.byTier).toEqual({});
  });
});

describe('loadTierLedger（5区分の元データ）', () => {
  test('区分ごとの件数が正しい', async () => {
    verdictRows = [1, 2, 3, 4, 5, 6, 7].map((id) => ({
      payload: JSON.stringify(verdict(id).payload),
      createdAt: at(0),
    }));
    transitionRows = [
      {
        taskId: 1,
        cause: 'verify_repair',
        metadata: JSON.stringify({ findings: [] }),
        createdAt: at(1),
      },
      { taskId: 2, cause: 'ci_repair', metadata: null, createdAt: at(1) },
      { taskId: 3, cause: 'requirement_evidence_replan', metadata: null, createdAt: at(1) },
      // A bounce without jury findings (e.g. a failed check) is not a review problem.
      {
        taskId: 7,
        cause: 'verify_repair',
        metadata: JSON.stringify({ reason: 'lint' }),
        createdAt: at(1),
      },
    ];
    gateRows = [{ payload: JSON.stringify({ taskId: 6, outcome: 'stopped' }), createdAt: at(2) }];
    concernRows = [
      { taskId: 4, tags: JSON.stringify(['source:user']), createdAt: at(20) },
      // Process reviewers file right after completion by design — not a miss.
      { taskId: 4, tags: JSON.stringify(['source:process_retro']), createdAt: at(21) },
    ];
    taskRows = [
      { id: 4, status: 'completed', completedAt: at(10) },
      { id: 5, status: 'blocked', completedAt: null },
    ];
    const l = await loadTierLedger(at(30));
    expect(l?.belowTierRelieved.byKind).toEqual({
      jury: 2,
      ci: 1,
      requirement: 1,
      postMerge: 1,
      blockedAfterProceed: 1,
    });
    expect(l?.belowTierRelieved).toMatchObject({ proceeded: 7, withProblem: 6 });
  });

  test('読めなければ null（日次レポートは止めない）', async () => {
    verdictRows = null as unknown as typeof verdictRows;
    expect(await loadTierLedger(at(0))).toBeNull();
  });
});

describe('日次レポートの本文', () => {
  test('AI 整形なしの本文に節「検証の格の緩和」と件数が出る', () => {
    const ledger = aggregateTierLedger(
      [verdict(1), verdict(2), verdict(3, { relieved: false, proceeded: false })],
      [{ taskId: 1, kind: 'ci', at: at(5) }],
    );
    const data = buildDailyReportData(
      {
        tasks: [],
        prs: [],
        concerns: [],
        decisions: [],
        restarts: { fromCycleLog: 0, fromNotifications: 0 },
        themes: [],
        queueCandidates: [],
        tierLedger: ledger,
      },
      at(0),
    );
    const md = formatDailyReport(data);
    expect(md).toContain('## 検証の格の緩和');
    expect(md).toContain('- 格が下で進めた回: 2（うち後で問題あり 1）');
    expect(md).toContain('- 格が下で保留した回: 1');
    expect(md).toContain('| standard | 2 | 1 | 50% | 0 | 1 | 0 | 0 | 0 |');
  });

  test('集計が読めなければ節を出さない', () => {
    const data = buildDailyReportData(
      {
        tasks: [],
        prs: [],
        concerns: [],
        decisions: [],
        restarts: { fromCycleLog: 0, fromNotifications: 0 },
        themes: [],
        queueCandidates: [],
      },
      at(0),
    );
    expect(formatDailyReport(data)).not.toContain('検証の格の緩和');
  });
});

describe('notifyTierComparisonIfDue', () => {
  const standardPasses = (n: number) =>
    Array.from({ length: n }, (_, i) => verdict(100 + i, { belowTier: false, relieved: false }));
  const premiumPasses = [
    verdict(1, { verifierTier: 'premium', belowTier: false, relieved: false }),
  ];

  test('standard の合格が30件なら通知しない', async () => {
    const l = aggregateTierLedger([...standardPasses(30), ...premiumPasses], []);
    expect(await notifyTierComparisonIfDue(l)).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('31件で1回通知し、本文に格ごとの割合が入る', async () => {
    const l = aggregateTierLedger(
      [...standardPasses(31), ...premiumPasses],
      [{ taskId: 100, kind: 'jury', at: at(5) }],
    );
    expect(await notifyTierComparisonIfDue(l)).toBe(true);
    expect(createNotification).toHaveBeenCalledTimes(1);
    const n = createNotification.mock.calls[0][0];
    expect(n.title).toBe(TIER_COMPARISON_TITLE);
    expect(n.type).toBe('daily_report');
    expect(n.message).toContain('standard 1/31');
    expect(n.message).toContain('premium 0/1');
    expect(appendEvent.mock.calls[0][0].eventType).toBe('verifier_tier_comparison_notified');
  });

  test('31件でも通知済みの記録があれば通知しない', async () => {
    notifiedEvent = { id: 3 };
    const l = aggregateTierLedger(standardPasses(31), []);
    expect(await notifyTierComparisonIfDue(l)).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('保留した回は数えない（30件の合格と保留5件では通知しない）', async () => {
    const held = Array.from({ length: 5 }, (_, i) =>
      verdict(200 + i, { relieved: false, proceeded: false }),
    );
    const l = aggregateTierLedger([...standardPasses(30), ...held], []);
    expect(l.standardProceeded).toBe(30);
    expect(await notifyTierComparisonIfDue(l)).toBe(false);
  });

  test('集計が読めなければ通知しない', async () => {
    expect(await notifyTierComparisonIfDue(null)).toBe(false);
  });
});

// Verifier R3 (2026-11-28): the cumulative ledger stopped at the first 5,000
// rows, so every pass and problem past it vanished from the report and notice.
describe('loadTierLedger reads the whole cumulative ledger', () => {
  test('5,001 standard passes across page boundaries are all counted, with a problem on the last', async () => {
    verdictRows = Array.from({ length: 5001 }, (_, i) => ({
      id: i + 1,
      payload: JSON.stringify({
        ...verdict(10_000 + i, { belowTier: false, relieved: false }).payload,
      }),
      createdAt: at(0),
    }));
    transitionRows = [{ taskId: 15_000, cause: 'ci_repair', metadata: null, createdAt: at(5) }];
    const l = await loadTierLedger(at(30));
    expect(l?.standardProceeded).toBe(5001);
    expect(l?.byTier.standard).toMatchObject({ proceeded: 5001, withProblem: 1 });
    expect(await notifyTierComparisonIfDue(l)).toBe(true);
  });

  test('exactly one full page (1,000 rows) is read once and stops', async () => {
    verdictRows = Array.from({ length: 1000 }, (_, i) => ({
      id: i + 1,
      payload: JSON.stringify(verdict(20_000 + i).payload),
      createdAt: at(0),
    }));
    expect((await loadTierLedger(at(30)))?.standardProceeded).toBe(1000);
  });
});
