/**
 * self-review-panel.test (task 1587, acceptance criteria 1 and 4)
 *
 * Four lens reviewers run side by side, a higher model bundles them, and only
 * findings whose file and line exist in the worktree come back. Model calls are
 * injected; the worktree is a real temporary directory.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { MODEL_TIER_TABLE } from '../../ai/model-tier-table/tier-table-data';
import {
  setModelOverridesDirForTest,
  writeModelOverrides,
} from '../../ai/model-tier-table/model-overrides-store';
import { join } from 'path';
import { getAggregatorModel, PANEL_LENSES, runSelfReviewPanel } from './self-review-panel';
import { SELF_REVIEW_MODEL } from './self-review-runner';

let wt = '';
beforeAll(() => {
  wt = mkdtempSync(join(tmpdir(), 'sr-panel-'));
  writeFileSync(join(wt, 'a.ts'), 'one\ntwo\nthree\n');
});
afterAll(() => rmSync(wt, { recursive: true, force: true }));

const input = () => ({
  taskTitle: 'T',
  planContent: 'plan',
  acceptanceCriteria: ['照会に失敗したら撤退する'],
  diffText: '2|+two',
  worktreePath: wt,
});

const memberReply = (file: string | undefined, line: number | undefined, summary: string) =>
  JSON.stringify({
    findings: [{ severity: 'major', perspective: 'ordering', summary, file, line }],
  });

/** Lens replies keyed by the order the lenses start; the aggregator echoes every candidate. */
function stub(
  members: (() => Promise<string>)[],
  aggregate: (prompt: string) => Promise<string>,
  calls: { model: string; prompt: string; timeoutMs: number }[] = [],
) {
  let started = 0;
  return async (model: string, prompt: string, timeoutMs: number) => {
    calls.push({ model, prompt, timeoutMs });
    if (model === getAggregatorModel()) return aggregate(prompt);
    return members[started++]!();
  };
}

const echo = (groups: { sources: string[]; file?: string; line?: number }[]) => async () =>
  JSON.stringify({ findings: groups });

const FOUR = [
  async () => memberReply('a.ts', 2, 'real'),
  async () => memberReply('a.ts', 99, 'line past the end'),
  async () => memberReply('ghost.ts', 1, 'missing file'),
  async () => memberReply(undefined, undefined, 'no evidence'),
];

describe('集約役のモデル（場面 7）', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sr-agg-'));
    setModelOverridesDirForTest(dir);
  });
  afterAll(() => {
    setModelOverridesDirForTest(null);
    rmSync(dir, { recursive: true, force: true });
  });

  test('上書きに claude-sonnet-5-6 があれば集約役は 5.6 になる', async () => {
    const sonnet55 = MODEL_TIER_TABLE.find((e) => e.modelId === 'claude-sonnet-5-5')!;

    writeModelOverrides([
      { ...sonnet55, modelId: 'claude-sonnet-5-6', aliases: [], unverified: ['料金', '段'] },
    ]);
    expect(getAggregatorModel()).toBe('claude-sonnet-5-6');
    const calls: { model: string; prompt: string; timeoutMs: number }[] = [];
    await runSelfReviewPanel(input(), { callModel: stub(FOUR, echo([]), calls) });
    expect(calls[calls.length - 1]!.model).toBe('claude-sonnet-5-6');
  });
});

describe('runSelfReviewPanel', () => {
  test('returns only findings with an existing file and line (acceptance 1)', async () => {
    const calls: { model: string; prompt: string; timeoutMs: number }[] = [];
    const r = await runSelfReviewPanel(input(), {
      callModel: stub(
        FOUR,
        echo([
          { sources: ['c1'], file: 'a.ts', line: 2 },
          { sources: ['c2'], file: 'a.ts', line: 99 },
          { sources: ['c3'], file: 'ghost.ts', line: 1 },
          { sources: ['c4'] },
        ]),
        calls,
      ),
    });
    expect(r.status).toBe('ok');
    expect(r.findings.map((f) => [f.file, f.line])).toEqual([['a.ts', 2]]);
    expect(r.findings[0]!.fileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.stats).toEqual({
      candidates: 4,
      kept: 1,
      merged: 0,
      droppedByAggregator: 0,
      droppedByEvidence: 3,
    });
    const aggregatorPrompt = calls.at(-1)!.prompt;
    expect(aggregatorPrompt).toContain('"file":"a.ts","line":99');
    expect(aggregatorPrompt).toContain('"file":"ghost.ts","line":1');
  });

  test('four cheap lens reviews then one higher model; no tier rule (acceptance 4)', async () => {
    const calls: { model: string; prompt: string; timeoutMs: number }[] = [];
    await runSelfReviewPanel(input(), {
      callModel: stub(FOUR, echo([]), calls),
    });
    expect(calls.map((c) => c.model)).toEqual([
      ...Array(4).fill(SELF_REVIEW_MODEL),
      getAggregatorModel(),
    ]);

    expect(calls.every((c) => c.timeoutMs === 180_000)).toBe(true);
    PANEL_LENSES.forEach((lens, i) => expect(calls[i]!.prompt).toContain(lens.focus));
    expect(new Set(PANEL_LENSES.map((l) => l.id)).size).toBe(4);
  });

  test('the four lenses run side by side', async () => {
    let running = 0;
    let peak = 0;
    const slow = async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return '{"findings":[]}';
    };
    await runSelfReviewPanel(input(), { callModel: stub([slow, slow, slow, slow], echo([])) });
    expect(peak).toBe(4);
  });

  test('no candidates → the aggregator is not called', async () => {
    const calls: { model: string; prompt: string; timeoutMs: number }[] = [];
    const none = async () => '{"findings":[]}';
    const r = await runSelfReviewPanel(input(), {
      callModel: stub([none, none, none, none], echo([]), calls),
    });
    expect(r.status).toBe('ok');
    expect(calls).toHaveLength(4);
    expect(r.stats.candidates).toBe(0);
  });

  test('one failed and one hung lens: the rest are still used', async () => {
    const r = await runSelfReviewPanel(input(), {
      memberTimeoutMs: 30,
      callModel: stub(
        [
          FOUR[0]!,
          async () => {
            throw new Error('cli exited 1');
          },
          () => new Promise<string>(() => {}),
          async () => 'garbage',
        ],
        echo([{ sources: ['c1'], file: 'a.ts', line: 2 }]),
      ),
    });
    expect(r.status).toBe('ok');
    expect(r.findings).toHaveLength(1);
    expect(r.members.map((m) => m.status)).toEqual([
      'ok',
      'model_failed',
      'timeout',
      'unparseable',
    ]);
  });

  test.each([
    ['model_failed', () => Promise.reject(new Error('down'))],
    ['timeout', () => new Promise<string>(() => {})],
    ['unparseable', async () => 'no json'],
  ] as const)('every lens ends %s → that status, no findings, no throw', async (status, member) => {
    const r = await runSelfReviewPanel(input(), {
      memberTimeoutMs: 20,
      callModel: stub([member, member, member, member], echo([])),
    });
    expect(r.status).toBe(status);
    expect(r.findings).toEqual([]);
  });

  test.each([
    [
      'throws',
      async () => {
        throw new Error('down');
      },
    ],
    ['hangs', () => new Promise<string>(() => {})],
    ['is unparseable', async () => 'no json'],
  ] as const)('aggregator %s → aggregation_failed with no raw findings', async (_n, aggregate) => {
    const r = await runSelfReviewPanel(input(), {
      aggregateTimeoutMs: 20,
      callModel: stub(FOUR, aggregate),
    });
    expect(r.status).toBe('aggregation_failed');
    expect(r.findings).toEqual([]);
    expect(r.stats).toEqual({
      candidates: 4,
      kept: 0,
      merged: 0,
      droppedByAggregator: 4,
      droppedByEvidence: 0,
    });
    const s = r.stats;
    expect(s.candidates).toBe(s.kept + s.merged + s.droppedByAggregator + s.droppedByEvidence);
  });

  test('records whether the diff was truncated', async () => {
    const none = async () => '{"findings":[]}';
    const r = await runSelfReviewPanel(
      { ...input(), diffText: '…[省略: 途中まで]' },
      { callModel: stub([none, none, none, none], echo([])) },
    );
    expect(r.diffTruncated).toBe(true);
  });

  // Acceptance 2: no pass/fail path reads what the panel returned.
  test('the verifier and the diff review never read the self-review', () => {
    const dir = join(import.meta.dir, '../../agents/verification');
    const sources = (readdirSync(dir, { recursive: true }) as string[]).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
    );
    expect(sources.length).toBeGreaterThan(10);
    const readers = sources.filter((f) =>
      /self-review-|\.selfReview\b/.test(readFileSync(join(dir, f), 'utf8')),
    );
    expect(readers).toEqual([]);
  });

  test('panel modules never reach jury seating or verifier eligibility (acceptance 4)', () => {
    for (const name of ['self-review-panel', 'self-review-aggregator', 'self-review-once']) {
      const src = readFileSync(join(import.meta.dir, `${name}.ts`), 'utf8');
      const imports = src.split(/\r?\n/).filter((l) => /\bimport\b|from '/.test(l));
      expect(imports.join(' ')).not.toMatch(/jury-seats|juror-call|verifier-eligibility/);
      expect(src).not.toContain('assignSeats(');
    }
  });
});
