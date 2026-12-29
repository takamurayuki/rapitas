/**
 * self-review-once.test (task 1587, acceptance criterion 3)
 *
 * The panel runs once per task; later runs call no model and carry the findings
 * over until their file changes. Storage is an in-memory event list standing in
 * for TimelineEvent; the worktree is a real temporary directory.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getAggregatorModel } from './self-review-panel';
import { runSelfReviewForJob, type PanelOnceDeps } from './self-review-once';

type Event = { eventType: string; correlationId: string; payload: Record<string, unknown> };

let wt = '';
const ORIGINAL = 'one\ntwo\n';
beforeEach(() => {
  wt = mkdtempSync(join(tmpdir(), 'sr-once-'));
  writeFileSync(join(wt, 'a.ts'), ORIGINAL);
});
afterEach(() => rmSync(wt, { recursive: true, force: true }));

const inputs = { acceptanceCriteria: ['照会に失敗したら撤退する'], taskText: 'T\nbody' };
const KEY = 'ordering|-|a.ts|L2';

function harness(over: Partial<PanelOnceDeps> = {}, events: Event[] = []) {
  const calls: string[] = [];
  const deps: Partial<PanelOnceDeps> = {
    latest: async (eventType, correlationId) =>
      events.findLast((e) => e.eventType === eventType && e.correlationId === correlationId)
        ?.payload ?? null,
    append: async (eventType, correlationId, payload) => {
      events.push({ eventType, correlationId, payload: JSON.parse(JSON.stringify(payload)) });
    },
    loadDiff: async () => '2|+two',
    isOff: async () => false,
    loadPastViewpoints: async () => [],
    callModel: async (model) => {
      calls.push(model);
      if (model === getAggregatorModel())
        return '{"findings":[{"sources":["c1"],"file":"a.ts","line":2}]}';
      return '{"findings":[{"summary":"x","perspective":"ordering","file":"a.ts","line":2}]}';
    },
    ...over,
  };
  const run = (taskId = 7) => runSelfReviewForJob(taskId, wt, inputs, deps);
  const of = (type: string) => events.filter((e) => e.eventType === type);
  return { run, calls, events, of, deps };
}

describe('once per task (acceptance 3)', () => {
  test('the second run calls no model and returns the same findings', async () => {
    const h = harness();
    const first = await h.run();
    const second = await h.run();
    expect(h.calls).toHaveLength(5);
    expect(first.status).toBe('ok');
    expect(second.findings.map((f) => f.key)).toEqual([KEY]);
    expect(first.findings.map((f) => f.key)).toEqual([KEY]);
    expect(second.scenarioRows.map((r) => r.id)).toContain('AC1-main');
    expect(h.of('self_review_panel_resolution')).toHaveLength(0);
  });

  test('concurrent runs of one task start one panel', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const events: Event[] = [];
    const h = harness({}, events);
    const append = h.deps.append!;
    h.deps.append = async (...args) => {
      await gate;
      await append(...args);
    };
    const both = Promise.all([h.run(), h.run()]);
    release();
    const [a, b] = await both;
    expect(h.calls).toHaveLength(5);
    expect(a).toEqual(b);
    expect(h.of('self_review_panel_claimed')).toHaveLength(1);
  });

  test('a restarted process (new deps, same storage) calls no model', async () => {
    const events: Event[] = [];
    await harness({}, events).run();
    const after = harness({}, events);
    const r = await after.run();
    expect(after.calls).toEqual([]);
    expect(r.findings).toHaveLength(1);
  });

  test('another task has its own panel', async () => {
    const h = harness();
    await h.run(7);
    await h.run(8);
    expect(h.calls).toHaveLength(10);
  });

  test('only a finished record (job killed afterwards) still carries the findings', async () => {
    const events: Event[] = [];
    await harness({}, events).run();
    const after = harness(
      {},
      events.filter((e) => e.eventType === 'self_review_panel_finished'),
    );
    expect((await after.run()).findings).toHaveLength(1);
    expect(after.calls).toEqual([]);
  });

  test.each([
    ['off', { isOff: async () => true }],
    ['no_diff', { loadDiff: async () => '' }],
    [
      'no_diff',
      {
        loadDiff: async () => {
          throw new Error('git');
        },
      },
    ],
  ] as const)('%s does not consume the run', async (status, over) => {
    const events: Event[] = [];
    const h = harness(over, events);
    expect((await h.run()).status).toBe(status);
    expect(h.calls).toEqual([]);
    expect(events).toEqual([]);
  });

  test('a claim without a result is consumed', async () => {
    const h = harness({}, [
      {
        eventType: 'self_review_panel_claimed',
        correlationId: 'self-review-panel-7',
        payload: { taskId: 7 },
      },
    ]);
    expect((await h.run()).status).toBe('panel_consumed');
    expect(h.calls).toEqual([]);
  });

  test('a failed panel consumes the run and repeats its status', async () => {
    const h = harness({
      callModel: async () => {
        throw new Error('down');
      },
    });
    expect((await h.run()).status).toBe('model_failed');
    expect((await h.run()).status).toBe('model_failed');
    expect(h.of('self_review_panel_finished')).toHaveLength(1);
  });

  test('束ね失敗時の統計を保存し、再実行でもモデルを呼ばない', async () => {
    const h = harness();
    const call = h.deps.callModel!;
    let calls = 0;
    h.deps.callModel = async (...args) => {
      calls++;
      return args[0] === getAggregatorModel() ? 'no json' : call(...args);
    };
    expect((await h.run()).status).toBe('aggregation_failed');
    expect((await h.run()).status).toBe('aggregation_failed');
    expect(calls).toBe(5);
    const finished = h.of('self_review_panel_finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]!.payload).toMatchObject({
      status: 'aggregation_failed',
      findings: [],
      stats: { candidates: 4, kept: 0, merged: 0, droppedByAggregator: 4, droppedByEvidence: 0 },
    });
  });

  test('claim cannot be saved → no model is started', async () => {
    const h = harness({
      append: async () => {
        throw new Error('db');
      },
    });
    expect((await h.run()).status).toBe('save_failed');
    expect(h.calls).toEqual([]);
  });

  test('result cannot be saved → no findings are handed out', async () => {
    const h = harness();
    const append = h.deps.append!;
    h.deps.append = async (type, id, payload) => {
      if (type === 'self_review_panel_finished') throw new Error('db');
      await append(type, id, payload);
    };
    const r = await h.run();
    expect(r.status).toBe('save_failed');
    expect(r.findings).toEqual([]);
    expect((await h.run()).status).toBe('panel_consumed');
  });

  test('the finished record keeps the stats the daily report will read', async () => {
    const h = harness();
    await h.run();
    expect(h.of('self_review_panel_finished')[0]!.payload).toMatchObject({
      taskId: 7,
      status: 'ok',
      stats: { candidates: 4, kept: 1, merged: 0, droppedByAggregator: 3, droppedByEvidence: 0 },
      diffTruncated: false,
    });
  });
});

describe('carry over', () => {
  const resolutions = (h: ReturnType<typeof harness>) =>
    h.of('self_review_panel_resolution').map((e) => e.payload);

  test('a changed file resolves the finding once; restoring it reopens', async () => {
    const h = harness();
    await h.run();
    writeFileSync(join(wt, 'a.ts'), 'one\ntwo fixed\n');
    expect((await h.run()).findings).toEqual([]);
    expect((await h.run()).findings).toEqual([]);
    expect(resolutions(h)).toEqual([{ taskId: 7, resolvedKeys: [KEY], openKeys: [] }]);
    writeFileSync(join(wt, 'a.ts'), ORIGINAL);
    expect((await h.run()).findings.map((f) => f.key)).toEqual([KEY]);
    expect(resolutions(h).at(-1)).toEqual({ taskId: 7, resolvedKeys: [], openKeys: [KEY] });
    expect(h.calls).toHaveLength(5);
  });

  test('a deleted file resolves the finding', async () => {
    const h = harness();
    await h.run();
    rmSync(join(wt, 'a.ts'));
    expect((await h.run()).findings).toEqual([]);
    expect(resolutions(h)).toHaveLength(1);
  });

  test('an unreadable worktree keeps the finding open', async () => {
    const h = harness();
    await h.run();
    const r = await runSelfReviewForJob(7, join(wt, 'gone'), inputs, h.deps);
    expect(r.findings.map((f) => f.key)).toEqual([KEY]);
  });

  test.each(['self_review_panel_claimed', 'self_review_panel_finished'])(
    'reading %s fails → carry_unavailable, no model call',
    async (broken) => {
      const h = harness();
      await h.run();
      const latest = h.deps.latest!;
      h.deps.latest = async (type, id) => {
        if (type === broken) throw new Error('db');
        return latest(type, id);
      };
      expect((await h.run()).status).toBe('carry_unavailable');
      expect(h.calls).toHaveLength(5);
    },
  );

  test('a failed resolution write does not change the findings', async () => {
    const h = harness();
    await h.run();
    h.deps.append = async () => {
      throw new Error('db');
    };
    writeFileSync(join(wt, 'a.ts'), 'changed\n');
    const r = await h.run();
    expect(r.status).toBe('ok');
    expect(r.findings).toEqual([]);
  });
});

// Real call path: the default diff loader over an actual git repository.
describe('default diff loader', () => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: wt,
    });

  test('hands the reviewers new-file line numbers for edited and untracked files', async () => {
    git('init', '-q');
    git('add', 'a.ts');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(wt, 'a.ts'), 'one\ntwo\nadded\n');
    writeFileSync(join(wt, 'new.ts'), 'fresh\n');
    const prompts: string[] = [];
    const h = harness();
    delete h.deps.loadDiff;
    h.deps.callModel = async (_model, prompt) => {
      prompts.push(prompt);
      return '{"findings":[]}';
    };
    expect((await h.run()).status).toBe('ok');
    expect(prompts[0]).toContain('3|+added');
    expect(prompts[0]).toContain('1|+fresh');
  });
});
