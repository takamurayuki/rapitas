/**
 * self-review-runner.test
 *
 * The cheap self-review (task 1583): never stops the job on a model failure,
 * timeout or unparseable reply, bypasses jury seating and verifier
 * eligibility, and gives each finding a key that survives reordering.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const {
  SELF_REVIEW_MODEL,
  buildSelfReviewPrompt,
  findingKey,
  parseSelfReviewReply,
  runSelfReview,
} = await import('./self-review-runner');
import { SEVERITY_DEFINITION, buildScenarioRows } from '../../agents/verification/review-criteria';

const input = {
  taskTitle: 'T',
  planContent: 'plan',
  acceptanceCriteria: ['照会に失敗したら撤退する'],
  diffText: '+code',
};
const notOff = async () => false;

describe('runSelfReview', () => {
  test('ok: parses findings and keeps the scenario rows', async () => {
    let seenPrompt = '';
    const r = await runSelfReview(input, {
      isOff: notOff,
      callModel: async (prompt) => {
        seenPrompt = prompt;
        return 'note ```json\n{"findings":[{"severity":"major","perspective":"read_failure","criterion":"受入基準1","summary":"照会の失敗","evidence":"a.ts:1","paths":["a.ts"]}]}\n```';
      },
    });
    expect(r.status).toBe('ok');
    expect(r.model).toBe(SELF_REVIEW_MODEL);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.key).toBe('read_failure|AC1|a.ts');
    expect(r.scenarioRows.map((x) => x.id)).toContain('AC1-read_failure');
    expect(seenPrompt).toContain(SEVERITY_DEFINITION);
    expect(seenPrompt).toContain('AC1-read_failure');
  });

  test('model failure is recorded, not thrown', async () => {
    const r = await runSelfReview(input, {
      isOff: notOff,
      callModel: async () => {
        throw new Error('cli exited 1');
      },
    });
    expect(r.status).toBe('model_failed');
    expect(r.error).toContain('cli exited 1');
    expect(r.findings).toEqual([]);
  });

  test('unparseable reply is recorded', async () => {
    const r = await runSelfReview(input, { isOff: notOff, callModel: async () => 'no json here' });
    expect(r.status).toBe('unparseable');
  });

  test('off switch skips the call', async () => {
    let called = false;
    const r = await runSelfReview(input, {
      isOff: async () => true,
      callModel: async () => {
        called = true;
        return '{}';
      },
    });
    expect(r.status).toBe('off');
    expect(called).toBe(false);
  });

  test('empty diff skips the call', async () => {
    const r = await runSelfReview(
      { ...input, diffText: '  ' },
      { isOff: notOff, callModel: async () => '{}' },
    );
    expect(r.status).toBe('no_diff');
  });

  // The verifier-eligibility tier rule and jury seating do not apply to the
  // self-review (user decision 2026-11-27): the module must not reach them.
  test('never imports jury seating, juror calls or verifier eligibility', () => {
    const src = readFileSync(join(import.meta.dir, 'self-review-runner.ts'), 'utf8');
    const imports = src.split(/\r?\n/).filter((l) => /\bimport\b|from '/.test(l));
    expect(imports.join(' ')).not.toMatch(/jury-seats|juror-call|verifier-eligibility/);
    expect(src).not.toContain('assignSeats(');
    expect(src).toContain("'claude-haiku-4-5-20251001'");
  });
});

describe('parseSelfReviewReply', () => {
  test('missing fields get defaults; unknown perspective → main; empty summary dropped', () => {
    const f = parseSelfReviewReply(
      '{"findings":[{"summary":"x","perspective":"weird"},{"summary":""},{"severity":"minor","summary":"y"}]}',
    )!;
    expect(f).toHaveLength(2);
    expect(f[0]).toMatchObject({
      perspective: 'main',
      severity: 'major',
      paths: [],
      key: 'main|-|-',
    });
    expect(f[1]!.severity).toBe('minor');
  });

  test('no findings array → null', () => {
    expect(parseSelfReviewReply('{"verdict":"pass"}')).toBeNull();
    expect(parseSelfReviewReply('{broken')).toBeNull();
  });
});

// Task 1587: the panel needs a verifiable location for every finding.
describe('file and line (task 1587)', () => {
  const parse = (item: Record<string, unknown>) =>
    parseSelfReviewReply(JSON.stringify({ findings: [{ summary: 's', ...item }] }))![0]!;

  test('are kept, with the path normalized; a digit string line is accepted', () => {
    expect(parse({ file: './src\\a.ts', line: 12 })).toMatchObject({ file: 'src/a.ts', line: 12 });
    expect(parse({ file: 'a.ts', line: '7' }).line).toBe(7);
  });

  test.each([0, -1, 1.5, '5e2', '0x10', '5abc', '', null, undefined])(
    'line %p becomes null',
    (line) => {
      expect(parse({ file: 'a.ts', line }).line).toBeNull();
    },
  );

  test('missing file is null; the prompt asks for both and carries the lens focus', () => {
    expect(parse({}).file).toBeNull();
    const rows = buildScenarioRows(input.acceptanceCriteria);
    const p = buildSelfReviewPrompt({ ...input, focus: '順番の観点だけ' }, rows);
    expect(p).toContain('"file"');
    expect(p).toContain('"line"');
    expect(p).toContain('示せない指摘は書かない');
    expect(p).toContain('順番の観点だけ');
    expect(buildSelfReviewPrompt(input, rows)).not.toContain('今回見る観点');
  });
});

describe('findingKey', () => {
  test('is the same whatever the order or wording of the reply', () => {
    const a = parseSelfReviewReply(
      '{"findings":[{"summary":"A","perspective":"boundary","criterion":"受入基準2","paths":["b.ts"]},{"summary":"B","perspective":"duplicate","paths":["c.ts"]}]}',
    )!;
    const b = parseSelfReviewReply(
      '{"findings":[{"summary":"言い換え","perspective":"duplicate","paths":["c.ts"]},{"summary":"別の言い方","perspective":"boundary","criterion":"AC2","paths":["b.ts","z.ts"]}]}',
    )!;
    expect(new Set(a.map((f) => f.key))).toEqual(new Set(b.map((f) => f.key)));
  });

  test('format', () => {
    expect(findingKey({ perspective: 'ordering', criterion: null, paths: [] })).toBe(
      'ordering|-|-',
    );
  });
});

describe('buildSelfReviewPrompt', () => {
  test('carries the scenario table built from review-criteria', () => {
    const rows = buildScenarioRows(input.acceptanceCriteria);
    const p = buildSelfReviewPrompt(input, rows);
    for (const r of rows) expect(p).toContain(r.id);
    expect(p).toContain('合否は決めません');
  });
});

// Task 1583 F5: a model call that never returns ends as `timeout`, not a hang or a throw.
describe('runSelfReview time limit (F5)', () => {
  test('a never-resolving call with timeoutMs 20 → status timeout, no throw', async () => {
    const started = Date.now();
    const r = await runSelfReview(input, {
      isOff: notOff,
      timeoutMs: 20,
      callModel: () => new Promise<string>(() => {}),
    });
    expect(r.status).toBe('timeout');
    expect(r.findings).toEqual([]);
    expect(r.scenarioRows.length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test('the time limit is passed to the model call', async () => {
    let seen = 0;
    await runSelfReview(input, {
      isOff: notOff,
      timeoutMs: 50,
      callModel: async (_p, t) => {
        seen = t;
        return '{"findings":[]}';
      },
    });
    expect(seen).toBe(50);
  });
});
