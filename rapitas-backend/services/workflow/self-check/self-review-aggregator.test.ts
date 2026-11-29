/**
 * self-review-aggregator.test (task 1587)
 *
 * The aggregator's output is bound to its candidates: invented findings and
 * locations are dropped, duplicates merge, and the stats always add up.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildAggregatorPrompt,
  finalizeAggregation,
  parseAggregatorReply,
  type PanelCandidate,
  type PanelStats,
} from './self-review-aggregator';

function candidate(id: string, over: Partial<PanelCandidate> = {}): PanelCandidate {
  return {
    id,
    key: 'k',
    perspective: 'ordering',
    scenarioId: 'AC1-ordering',
    severity: 'major',
    criterion: '受入基準1',
    summary: `summary ${id}`,
    evidence: 'a.ts:3',
    paths: ['a.ts'],
    file: 'a.ts',
    line: 3,
    ...over,
  };
}

const CANDIDATES = [
  candidate('c1'),
  candidate('c2', { severity: 'blocker' }),
  candidate('c3', { file: 'b.ts', line: 7 }),
  candidate('c4', { file: null, line: null }),
];
const reply = (findings: unknown[]) => JSON.stringify({ findings });
const run = (findings: unknown[], verified = true) => {
  const parsed = parseAggregatorReply(reply(findings), CANDIDATES)!;
  return finalizeAggregation(
    parsed,
    CANDIDATES,
    parsed.groups.map(() => (verified ? 'hash' : null)),
  );
};
const sum = (s: PanelStats) => s.kept + s.merged + s.droppedByAggregator + s.droppedByEvidence;

describe('buildAggregatorPrompt', () => {
  test('carries every candidate id with its file and line, and the diff', () => {
    const p = buildAggregatorPrompt(CANDIDATES, '3|+code');
    for (const id of ['c1', 'c2', 'c3', 'c4']) expect(p).toContain(`"id":"${id}"`);
    expect(p).toContain('"file":"b.ts","line":7');
    expect(p).toContain('3|+code');
    expect(p).toContain('sources');
  });
});

describe('parse + finalize', () => {
  test('merges duplicates, keeps the highest severity and appends the line to the key', () => {
    const { findings, stats } = run([{ sources: ['c1', 'c2'], file: 'a.ts', line: 3 }]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      key: 'ordering|AC1|a.ts|L3',
      severity: 'blocker',
      file: 'a.ts',
      line: 3,
      fileHash: 'hash',
    });
    expect(findings[0]!.paths[0]).toBe('a.ts');
    expect(stats).toEqual({
      candidates: 4,
      kept: 1,
      merged: 1,
      droppedByAggregator: 2,
      droppedByEvidence: 0,
    });
  });

  test('two groups with the same key merge into one finding', () => {
    const { findings, stats } = run([
      { sources: ['c1'], file: 'a.ts', line: 3 },
      { sources: ['c2'], file: 'a.ts', line: 3 },
    ]);
    expect(findings).toHaveLength(1);
    expect(stats.merged).toBe(1);
    expect(sum(stats)).toBe(stats.candidates);
  });

  test.each([
    ['unknown source ids only', { sources: ['c9'], file: 'a.ts', line: 3 }, 0],
    ['no sources', { file: 'a.ts', line: 3 }, 0],
    ['no file', { sources: ['c1'], line: 3 }, 1],
    ['no line', { sources: ['c1'], file: 'a.ts' }, 1],
    ['invented line', { sources: ['c1'], file: 'a.ts', line: 99 }, 1],
    ['invented file', { sources: ['c1'], file: 'z.ts', line: 3 }, 1],
    ["another candidate's location", { sources: ['c1'], file: 'b.ts', line: 7 }, 1],
    ['location-less candidate', { sources: ['c4'], file: 'a.ts', line: 3 }, 1],
  ])('%s is dropped', (_name, group, droppedByEvidence) => {
    const { findings, stats } = run([group]);
    expect(findings).toEqual([]);
    expect(stats.droppedByEvidence).toBe(droppedByEvidence);
    expect(sum(stats)).toBe(4);
  });

  test('a group failing the worktree check counts as droppedByEvidence', () => {
    const { findings, stats } = run([{ sources: ['c1', 'c2'], file: 'a.ts', line: 3 }], false);
    expect(findings).toEqual([]);
    expect(stats).toMatchObject({ droppedByEvidence: 2, droppedByAggregator: 2, merged: 0 });
  });

  test('a candidate belongs to one finding only', () => {
    const { findings, stats } = run([
      { sources: ['c1'], file: 'a.ts', line: 3 },
      { sources: ['c1'], file: 'a.ts', line: 3, perspective: 'boundary' },
    ]);
    expect(findings).toHaveLength(1);
    expect(sum(stats)).toBe(4);
  });

  test('unparseable reply is null; an empty findings array drops everything', () => {
    expect(parseAggregatorReply('sorry', CANDIDATES)).toBeNull();
    expect(parseAggregatorReply('{"verdict":"ok"}', CANDIDATES)).toBeNull();
    expect(run([]).stats).toMatchObject({ kept: 0, droppedByAggregator: 4 });
  });
});
