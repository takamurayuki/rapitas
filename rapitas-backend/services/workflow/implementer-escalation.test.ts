/**
 * implementer-escalation テスト
 *
 * 実装役を上位モデルへ上げるのは、記録された実測値で能力不足が観測されたとき
 * だけ、という判定のケース表（タスク1757）。差し戻しの理由の文は使わない。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger }));

let events: Array<{ payload: unknown; createdAt: Date }> = [];
let runRows: Array<{ modelName: string | null; createdAt: Date }> = [];
let planChangedAt: Date | null = null;
let failing: 'timeline' | 'runs' | 'window' | 'both-sync-runs' | null = null;

mock.module('../memory/timeline', () => ({
  appendEvent: async () => ({ id: 1 }),
  deleteEvents: async () => 0,
  queryEvents: async () => {
    if (failing === 'timeline' || failing === 'both-sync-runs') throw new Error('timeline down');
    // Newest first, like the real query.
    return { events: [...events].reverse(), total: events.length, limit: 100, offset: 0 };
  },
}));
mock.module('../../config/database', () => ({
  prisma: {
    agentExecution: {
      // Not async: 'both-sync-runs' must throw synchronously, like a client
      // that has no such model at all.
      findMany: () => {
        if (failing === 'both-sync-runs') throw new Error('no such model');
        if (failing === 'runs') return Promise.reject(new Error('db down'));
        return Promise.resolve(runRows);
      },
    },
    workflowTransition: {
      findFirst: async () => {
        if (failing === 'window') throw new Error('db down');
        return planChangedAt ? { createdAt: planChangedAt } : null;
      },
      findMany: async () => [],
    },
    activityLog: { findFirst: async () => null },
  },
}));

const { judgeImplementerEscalation, loadImplementerSignals, implementerCeiling } =
  await import('./implementer-escalation');

const SONNET = 'claude-sonnet-5-5';
const SOL = 'gpt-6.1-sol';
const OPUS = 'claude-opus-5-5';
const HAIKU = 'claude-haiku-5-5';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 0, minute));

type Check = Record<string, unknown>;
const check = (name: string, errorCount: number, extra: Check = {}): Check => ({
  name,
  ran: true,
  ok: errorCount === 0,
  errorCount,
  details: '',
  ...extra,
});
const measured = (minute: number, checks: Check[], changedFiles: string[] = []) => ({
  measuredAt: at(minute).toISOString(),
  result: { checks, changedFiles },
});
const run = (minute: number, modelName: string | null = SONNET) => ({
  modelName,
  createdAt: at(minute),
});

type Judge = Parameters<typeof judgeImplementerEscalation>;
const judge = (m: unknown[], r: unknown[] = [run(0), run(10), run(20)]) =>
  judgeImplementerEscalation(m as Judge[0], r as Judge[1]);

/** Two measured standard runs with the given checks. */
const pair = (before: Check[], after: Check[], changed: string[] = []) => [
  measured(1, before, changed),
  measured(11, after, changed),
];

const CHANGED = ['src/a.ts', 'src/a.test.ts', 'src/b.test.ts'];
const testCheck = (errorCount: number, failureFiles: string[], extra: Check = {}) =>
  check('test', errorCount, { failureFiles, ...extra });

describe('機械の検査の失敗件数', () => {
  test.each([
    ['同じ', 3, 3, '3→3'],
    ['増えた', 3, 5, '3→5'],
  ])('%s なら上げる', (_label, before, after, values) => {
    const r = judge(pair([check('typecheck', before)], [check('typecheck', after)]));
    expect(r?.reason).toContain('typecheck');
    expect(r?.reason).toContain(values);
  });

  test.each([
    ['減った', 3, 2],
    ['通った', 3, 0],
    ['もともと0件で増えた', 0, 2],
    ['両方0件', 0, 0],
  ])('%s なら上げない', (_label, before, after) => {
    expect(judge(pair([check('typecheck', before)], [check('typecheck', after)]))).toBeNull();
  });

  test('両方で読める検査だけを合計する（片方で読めない検査は数えない）', () => {
    const r = judge(
      pair(
        [check('typecheck', 3), check('lint', 0, { ran: false })],
        [check('typecheck', 2), check('lint', 9)],
      ),
    );
    expect(r).toBeNull();
  });

  test('機械の検査は通過し、差し戻しが要件・照合の文言だけなら上げない', () => {
    const passing = [
      check('typecheck', 0),
      check('lint', 0),
      check('test', 0),
      check('acceptance', 2, { advisory: true }),
      check('scope', 1),
    ];
    expect(judge(pair(passing, passing))).toBeNull();
  });
});

describe('測定値が読めないときは上げない', () => {
  test.each([
    ['unverifiable', { unverifiable: true }],
    ['indeterminate', { indeterminate: true }],
    ['notExecuted', { notExecuted: true }],
    ['advisory', { advisory: true }],
    ['timingNote', { timingNote: 'timed out' }],
    ['cause', { cause: 'port_in_use' }],
    ['未実行', { ran: false }],
  ])('%s の検査', (_label, mark) => {
    const checks = [check('test', 2, { failureFiles: ['src/a.test.ts'], ...mark })];
    expect(judge(pair(checks, checks, CHANGED))).toBeNull();
  });

  const failingChecks = [check('typecheck', 3)];
  test.each([
    ['実測なし', [], [run(0)]],
    ['実測が1件だけ', [measured(1, failingChecks)], [run(0)]],
    ['モデル不明', pair(failingChecks, failingChecks), [run(0), run(10, null)]],
    ['後の実行が premium', pair(failingChecks, failingChecks), [run(0), run(10, OPUS)]],
    ['前の実行が premium', pair(failingChecks, failingChecks), [run(0, OPUS), run(10)]],
    ['economy の実行', pair(failingChecks, failingChecks), [run(0, HAIKU), run(10)]],
    ['実行の記録なし', pair(failingChecks, failingChecks), []],
    ['同じ実行の実測が2件', pair(failingChecks, failingChecks), [run(0)]],
    ['実行と実測が同じ時刻（前の実行が無い）', pair(failingChecks, failingChecks), [run(1)]],
  ])('%s', (_label, measurements, runs) => {
    expect(judge(measurements, runs)).toBeNull();
  });

  test('Codex の標準モデルの2回でも判定する', () => {
    const r = judge(pair(failingChecks, failingChecks), [run(0, SOL), run(10, SOL)]);
    expect(r?.reason).toContain('3→3');
  });
});

describe('gpt-6.2-sol の2回の実行の実測を比べる', () => {
  const SOL_62 = 'gpt-6.2-sol';
  const runs = [run(0, SOL_62), run(10, SOL_62)];
  const types = (n: number) => [check('typecheck', n)];
  const failing = (n: number) => [testCheck(n, ['src/a.test.ts'])];

  test.each<[string, Check[], Check[], string | null]>([
    ['型検査 3→3', types(3), types(3), '3→3'],
    ['型検査 3→5', types(3), types(5), '3→5'],
    ['型検査 3→2', types(3), types(2), null],
    ['型検査 0→0', types(0), types(0), null],
    ['3→1 でも同じテストファイルが失敗', failing(3), failing(1), 'test.failureFiles'],
  ])('%s', (_label, before, after, expected) => {
    const r = judge(pair(before, after, CHANGED), runs);
    if (expected === null) expect(r).toBeNull();
    else expect(r?.reason).toContain(expected);
  });
});

describe('同じ失敗テストファイル', () => {
  test('件数が減っても同じテストファイルが残れば上げる', () => {
    const r = judge(
      pair(
        [testCheck(3, ['src/a.test.ts', 'src/b.test.ts'])],
        [testCheck(1, ['src/a.test.ts'])],
        CHANGED,
      ),
    );
    expect(r?.reason).toBe(
      '能力不足の実測: test.failureFiles [src/a.test.ts, src/b.test.ts]→[src/a.test.ts]',
    );
  });

  test('件数が減り、共通の失敗テストが無ければ上げない', () => {
    const r = judge(
      pair([testCheck(2, ['src/a.test.ts'])], [testCheck(1, ['src/b.test.ts'])], CHANGED),
    );
    expect(r).toBeNull();
  });

  test.each([
    ['全変更ファイルの代替値', CHANGED, {}],
    ['ソースファイルだけ', ['src/a.ts'], {}],
    [
      '変更前からの失敗',
      ['src/a.test.ts'],
      { preExistingFailures: ['rapitas-backend/src/a.test.ts'] },
    ],
  ])('%s ならテストの条件では上げない', (_label, files, extra) => {
    const r = judge(pair([testCheck(3, files, extra)], [testCheck(1, files, extra)], CHANGED));
    expect(r).toBeNull();
  });

  test('両方の条件を満たせば1つの理由に並べ、一覧は3件まで', () => {
    const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'];
    const r = judge(pair([testCheck(4, files)], [testCheck(4, files)], [...files, 'src/a.ts']));
    expect(r?.reason).toContain('(test) 4→4 / test.failureFiles');
    expect(r?.reason).not.toContain('d.test.ts');
  });
});

describe('格上げは持続する', () => {
  test('条件を満たす組の後に改善した実測があっても上げたまま、値は最初の組', () => {
    const r = judge(
      [
        measured(1, [check('typecheck', 3)]),
        measured(11, [check('typecheck', 4)]),
        measured(21, [check('typecheck', 0)]),
      ],
      [run(0), run(10), run(20, OPUS)],
    );
    expect(r?.reason).toContain('3→4');
  });

  test('同じ実行の実測は最新の1件だけを使う', () => {
    const r = judge(
      [
        measured(1, [check('typecheck', 9)]),
        measured(2, [check('typecheck', 3)]),
        measured(11, [check('typecheck', 5)]),
      ],
      [run(0), run(10)],
    );
    expect(r?.reason).toContain('3→5');
  });
});

describe('loadImplementerSignals', () => {
  const stored = (minute: number, errorCount: number) => ({
    createdAt: at(minute),
    payload: measured(minute, [check('typecheck', errorCount)]),
  });
  beforeEach(() => {
    events = [stored(1, 3), stored(11, 3)];
    runRows = [run(10), run(0)];
    planChangedAt = null;
    failing = null;
  });

  test('記録された実測と実行から格上げを決める', async () => {
    const r = await loadImplementerSignals('implementer', 7);
    expect(r.escalation?.reason).toContain('3→3');
    expect(r.repairCauses).toMatchObject({ capability: 0 });
  });

  test('implementer 以外は何も読まない', async () => {
    failing = 'timeline';
    expect(await loadImplementerSignals('planner', 7)).toEqual({
      repairCauses: null,
      escalation: null,
    });
  });

  test.each([['timeline'], ['runs'], ['window']] as const)(
    '%s の読み取りが失敗したら上げない',
    async (what) => {
      failing = what;
      expect((await loadImplementerSignals('implementer', 7)).escalation).toBeNull();
    },
  );

  test('実行の読み取りが同期的に失敗しても、実測の読み取りの失敗を取りこぼさない', async () => {
    failing = 'both-sync-runs';
    expect((await loadImplementerSignals('implementer', 7)).escalation).toBeNull();
    // bun fails the test if a rejection is left unhandled by the next tick.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  test('壊れた payload は読み飛ばす', async () => {
    events = [{ createdAt: at(1), payload: null }, ...events];
    expect((await loadImplementerSignals('implementer', 7)).escalation?.reason).toContain('3→3');
  });

  test('計画の変更より前の実測は比べない', async () => {
    planChangedAt = at(5);
    expect((await loadImplementerSignals('implementer', 7)).escalation).toBeNull();
  });
});

describe('implementerCeiling', () => {
  const escalation = { reason: '能力不足の実測: x 3→3' };
  test.each([
    ['格上げなし・予算内', null, undefined, 'standard', '標準から始める方針'],
    ['格上げなし・予算 standard', null, 'standard', 'standard', '標準から始める方針'],
    ['格上げなし・予算 economy', null, 'economy', 'economy', '標準から始める方針'],
    ['格上げなし・予算 premium', null, 'premium', 'standard', '標準から始める方針'],
    ['格上げ・予算内', escalation, undefined, undefined, '3→3'],
    ['格上げ・予算 standard', escalation, 'standard', 'standard', '予算上限により'],
  ] as const)('%s', (_label, measuredUp, budgetCapTier, expected, note) => {
    const r = implementerCeiling({
      escalation: measuredUp,
      budgetCapTier,
      budgetReason: budgetCapTier ? 'タスク予算超過' : undefined,
    });
    expect(r.hardCapTier).toBe(expected);
    expect(r.reasonNote).toContain(note);
  });
});
