/**
 * verify-round-io.test
 *
 * Acceptance criteria 4 and 5 (task 1583): round 1 tells the verifier to
 * build the whole scenario table — the same rows the implementer's self-check
 * uses — and report every unmet one together; later rounds narrow to the
 * previous unmet scenarios and the files changed since; every save records
 * the round with its late-finding count, once per body.
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { recordVerifyRound } = await import('./verify-round-io');
const { buildVerifyRoundContext } = await import('./verify-round-context');
import type { VerifyRoundDeps, VerifyRoundRecord } from './verify-round-io';
import { buildScenarioRows, renderScenarioTable } from '../../agents/verification/review-criteria';
import { rowsToCover } from '../self-check/self-check-handoff';

const CRITERIA = ['照会に失敗したら撤退する', '二重に完了しない'];

function harness(over: Partial<VerifyRoundDeps> = {}) {
  const rounds: VerifyRoundRecord[] = [];
  let hashes: Record<string, string> = {
    'rapitas-backend/services/a.ts': 'h1',
    'rapitas-backend/services/b.ts': 'h2',
  };
  const deps: VerifyRoundDeps = {
    readCriteria: async () => CRITERIA,
    changedFileHashes: async () => hashes,
    loadRounds: async () => [...rounds].reverse(),
    appendRound: async (_t, r) => {
      rounds.push(r);
    },
    previousRoundSection: async () => '## 前回の検証結果（引き継ぎ）',
    loadSelfCheck: async () => null,
    ...over,
  };
  return { deps, rounds, setHashes: (h: Record<string, string>) => (hashes = h) };
}

const verifyMd = (rows: string) =>
  `# 検証\n## 場面の表\n| 場面ID | 対象ファイル | 判定 | 根拠 |\n| --- | --- | --- | --- |\n${rows}\n`;

describe('buildVerifyRoundContext', () => {
  test('round 1: the full table from review-criteria — the rows the self-check covers — and report all at once', async () => {
    const h = harness();
    const ctx = await buildVerifyRoundContext(1, 'ja', h.deps);
    expect(ctx).toContain('1回目: すべての場面を洗い出す');
    expect(ctx).toContain('未達は1回でまとめて報告する');
    expect(ctx).toContain(renderScenarioTable(buildScenarioRows(CRITERIA)));
    const selfCheckIds = rowsToCover({ job: null, acceptanceCriteria: CRITERIA }).map((r) => r.id);
    for (const id of selfCheckIds) expect(ctx).toContain(`| ${id} |`);
    expect(ctx).toContain('| 場面ID | 対象ファイル | 判定 | 根拠 |');
    expect(ctx).toContain('## 前回の検証結果（引き継ぎ）');
  });

  test('round 2: narrowed to the previous unmet ids and the files changed since', async () => {
    const h = harness();
    await recordVerifyRound(
      1,
      verifyMd(
        '| AC1-read_failure | services/a.ts | ❌ | x |\n| AC1-main | services/a.ts | ✅ | y |',
      ),
      h.deps,
    );
    h.setHashes({
      'rapitas-backend/services/a.ts': 'h1-changed',
      'rapitas-backend/services/b.ts': 'h2',
    });
    const ctx = await buildVerifyRoundContext(1, 'ja', h.deps);
    expect(ctx).toContain('2回目: 範囲を絞る');
    expect(ctx).toContain('- AC1-read_failure');
    expect(ctx).toContain('- rapitas-backend/services/a.ts');
    expect(ctx).not.toContain('- rapitas-backend/services/b.ts');
    expect(ctx).toContain('遅れて見つかった指摘:');
    expect(ctx).not.toContain('1回目');
  });

  test('a re-plan that changes the criteria starts at round 1 again', async () => {
    const h = harness();
    await recordVerifyRound(1, verifyMd('| AC1-main | services/a.ts | ❌ | x |'), h.deps);
    const changed = { ...h.deps, readCriteria: async () => ['別の受入条件'] };
    expect(await buildVerifyRoundContext(1, 'ja', changed)).toContain('1回目');
  });

  test('hands over the latest self-check every round', async () => {
    const h = harness({
      loadSelfCheck: async () => ({
        runId: 'r9',
        rows: [{ id: 'AC1-main', tests: ['services/a.test.ts'] }],
        dismissals: [{ key: 'boundary|AC1|a.ts', reason: '空配列はルートで弾いている' }],
        decision: {
          ready: true,
          blockers: [],
          notes: [{ kind: 'self_review_unavailable', detail: 'timeout' }],
        },
      }),
    });
    const ctx = await buildVerifyRoundContext(1, 'ja', h.deps);
    expect(ctx).toContain('runId r9');
    expect(ctx).toContain('services/a.test.ts');
    expect(ctx).toContain('空配列はルートで弾いている');
    expect(ctx).toContain('self_review_unavailable');
  });

  test('read failures degrade to the carry-over only', async () => {
    const h = harness({
      readCriteria: async () => {
        throw new Error('db');
      },
    });
    expect(await buildVerifyRoundContext(1, 'ja', h.deps)).toBe('## 前回の検証結果（引き継ぎ）');
  });

  test('no criteria, no rounds, no self-check → only the carry-over', async () => {
    const h = harness({ readCriteria: async () => [], previousRoundSection: async () => '' });
    expect(await buildVerifyRoundContext(1, 'en', h.deps)).toBe('');
  });
});

describe('recordVerifyRound', () => {
  test('round 2 counts a new finding on unchanged code as late, and a repeat as repeat', async () => {
    const h = harness();
    const first = await recordVerifyRound(
      1,
      verifyMd('| AC1-read_failure | services/a.ts | ❌ | x |'),
      h.deps,
    );
    expect(first).toMatchObject({ round: 1, lateCount: 0, openIds: ['AC1-read_failure'] });
    const second = await recordVerifyRound(
      1,
      verifyMd(
        '| AC1-read_failure | services/a.ts | ❌ | x |\n| AC2-duplicate | services/b.ts | ❌ | 遅れて見つかった指摘: y |',
      ),
      h.deps,
    );
    expect(second).toMatchObject({ round: 2, lateCount: 1 });
    expect(second!.counts).toMatchObject({ repeat: 1, late: 1 });
  });

  test('the same body saved twice is recorded once', async () => {
    const h = harness();
    const md = verifyMd('| AC1-main | services/a.ts | ❌ | x |');
    await recordVerifyRound(1, md, h.deps);
    expect(await recordVerifyRound(1, md, h.deps)).toBeNull();
    expect(h.rounds).toHaveLength(1);
  });

  test('a report without the table is recorded with scenarioTableMissing', async () => {
    const h = harness();
    const r = await recordVerifyRound(1, '# 検証\n表なし', h.deps);
    expect(r).toMatchObject({ scenarioTableMissing: true, openIds: [] });
  });

  // NOTE: Task 1583 F4 — an unreadable hash is recorded as unknown (null), not as "no files".
  test('a failure to read hashes still records the round', async () => {
    const h = harness({
      changedFileHashes: async () => {
        throw new Error('git');
      },
    });
    expect(
      await recordVerifyRound(1, verifyMd('| AC1-main | a.ts | ✅ | x |'), h.deps),
    ).toMatchObject({
      round: 1,
      fileHashes: null,
    });
  });

  test('a storage failure returns null and never throws', async () => {
    const h = harness({
      appendRound: async () => {
        throw new Error('db');
      },
    });
    expect(await recordVerifyRound(1, verifyMd('| AC1-main | a.ts | ❌ | x |'), h.deps)).toBeNull();
  });
});

// Task 1583 F4: an unreadable file hash must not narrow round 2 to "nothing changed".
describe('unknown file hashes do not narrow the scope (F4)', () => {
  const firstRound = verifyMd('| AC1-read_failure | services/a.ts | ❌ | x |');
  const notNarrowed = (ctx: string) => {
    expect(ctx).toContain('取得できなかった');
    expect(ctx).toContain('範囲を絞らず');
    expect(ctx).not.toContain('### 前回から変わったファイル\n\n- なし');
  };

  test('the current hashes cannot be read', async () => {
    const h = harness();
    await recordVerifyRound(1, firstRound, h.deps);
    const failing = {
      ...h.deps,
      changedFileHashes: async (): Promise<Record<string, string>> => {
        throw new Error('git');
      },
    };
    notNarrowed(await buildVerifyRoundContext(1, 'ja', failing));
  });

  test('the previous round stored null hashes', async () => {
    const h = harness({
      changedFileHashes: async () => {
        throw new Error('git');
      },
    });
    await recordVerifyRound(1, firstRound, h.deps);
    expect(h.rounds[0]!.fileHashes).toBeNull();
    const readable = { ...h.deps, changedFileHashes: async () => ({ 'services/a.ts': 'h1' }) };
    notNarrowed(await buildVerifyRoundContext(1, 'ja', readable));
  });

  test('en wording also says the scope is not narrowed', async () => {
    const h = harness();
    await recordVerifyRound(1, firstRound, h.deps);
    const failing = {
      ...h.deps,
      changedFileHashes: async (): Promise<Record<string, string>> => {
        throw new Error('git');
      },
    };
    const ctx = await buildVerifyRoundContext(1, 'en', failing);
    expect(ctx).toContain('could not be read');
    expect(ctx).not.toContain('- なし');
  });
});
