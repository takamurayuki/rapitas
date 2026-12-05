/**
 * workflow-orchestrator-overlap-guard.hold-kind.test
 *
 * Task 1600: a hold by the open-PR overlap guard also returns what the runner
 * needs to park the item and give the theme slot back — the kind, the PR
 * numbers waited on, the overlapping files and the ceiling — while the hold
 * judgement itself is unchanged. Split from workflow-orchestrator-overlap-guard.test.ts
 * (over 300 lines). Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../observability', () => ({ logCycleEvent: () => {} }));
const MAX_HOLD_MS = 30 * 60 * 1000;
mock.module('../scheduling/merge-barrier/merge-barrier', () => ({
  getMergeBarrierMaxHoldMs: () => MAX_HOLD_MS,
}));

const { guardImplementOverlap, resetOverlapGuardState } =
  await import('./workflow-orchestrator-overlap-guard');

const IMPLEMENTER = { role: 'implementer', outputFile: null, nextStatus: 'in_progress' } as const;
const TASK = { themeId: 1, theme: { workingDirectory: 'C:/repo' } };
const SUPPRESSIONS = 'rapitas-backend/services/system/log-health-suppressions.ts';
const nowMs = 1_000_000;
let prFiles: Record<number, string[]> = {};

const deps = {
  openPrs: async () => [
    { prNumber: 533, linkedTaskId: 758, createdAt: new Date(nowMs - 60_000) },
    { prNumber: 534, linkedTaskId: 757, createdAt: new Date(nowMs - 60_000) },
  ],
  prFiles: async (_cwd: string, pr: number) => prFiles[pr] ?? [],
  artifact: async (_id: number, type: 'plan' | 'research') =>
    type === 'plan' ? null : `対象: \`${SUPPRESSIONS}\` と \`b.ts\``,
  parseFiles: (c: string) => [...c.matchAll(/`([^`]+)`/g)].map((m) => m[1]!),
  overlap: async (a: string[], b: string[]) => b.filter((f) => a.includes(f)),
  isParked: async () => false,
  isHalted: async () => false,
  ownPr: async () => null,
  now: () => nowMs,
};

const run = () => guardImplementOverlap(759, IMPLEMENTER, TASK, 'research_done', deps);

beforeEach(() => {
  resetOverlapGuardState();
  delete process.env.RAPITAS_IMPLEMENT_OVERLAP_HOLD;
});

describe('guardImplementOverlap — facts for the park', () => {
  test('one overlapping PR: kind, its number, the file and the ceiling', async () => {
    prFiles = { 533: [SUPPRESSIONS] };
    const r = await run();
    expect(r.done).toBe(true);
    if (!r.done) return;
    expect(r.result).toMatchObject({
      skipped: true,
      holdKind: 'overlap',
      holdPeerPrNumbers: [533],
      holdFiles: [SUPPRESSIONS],
    });
    expect(r.result.holdUntil).toBe(new Date(nowMs + MAX_HOLD_MS).toISOString());
  });

  test('two overlapping PRs: both numbers, files without duplicates', async () => {
    prFiles = { 533: [SUPPRESSIONS], 534: [SUPPRESSIONS, 'b.ts'] };
    const r = await run();
    if (!r.done) throw new Error('expected a hold');
    expect(r.result.holdPeerPrNumbers).toEqual([533, 534]);
    expect(r.result.holdFiles).toEqual([SUPPRESSIONS, 'b.ts']);
  });

  test('no overlap: no hold and no park facts', async () => {
    prFiles = { 533: ['other.ts'] };
    expect(await run()).toEqual({ done: false });
  });
});
