/**
 * criteria-review.new-kinds.test
 *
 * The four finding kinds added in task 1950 (open_ended, prior_artifact,
 * unobtainable_evidence, independent_limits): they reach the researcher's
 * instruction, survive parsing, and are settled like `ambiguous`.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';

type Row = Record<string, unknown>;
let row: Row | null = null;
const taskUpdate = mock(async (_a: unknown) => ({}));
mock.module('../../config', () => ({
  prisma: { task: { findUnique: async () => row, update: taskUpdate } },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const written: Array<{ type: string; body: string }> = [];
mock.module('./workflow-file-utils', () => ({
  writeWorkflowFile: async (_id: number, type: string, body: string) => {
    written.push({ type, body });
  },
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('./transition-recorder', () => ({ recordTransition }));
mock.module('../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
const writeTaskCriteria = mock(async (_db: unknown, _input: Record<string, unknown>) => ({
  ok: true,
  revision: 'rev-after',
}));
mock.module('../task/task-criteria-write', () => ({ writeTaskCriteria }));

const { settleCriteriaFromResearch } = await import('./research-criteria-review');
const { REVIEW_FINDING_KINDS, parseCriteriaReview } = await import('./criteria-review');
const { buildRoleTexts } = await import('./workflow-role-prompts');

const NEW_KINDS = [
  'open_ended',
  'prior_artifact',
  'unobtainable_evidence',
  'independent_limits',
] as const;
const MARKERS = {
  ja: { rewrite: '書き直しは', example: '例:', notFlagged: '当たらない' },
  en: { rewrite: 'Rewrite:', example: 'e.g.', notFlagged: 'Not flagged' },
} as const;
const LABEL_JA: Record<string, string> = {
  open_ended: '確かめる場面が列挙されていない',
  prior_artifact: '前の段階の成果物だけを置き場所にしている',
  unobtainable_evidence: '手に入るか分からない記録を求めている',
  independent_limits: '関係する上限を別々の数字で決めている',
};

const task = (over: Row = {}): Row => ({
  id: 7,
  title: 't',
  workflowStatus: 'research_done',
  acceptanceCriteria: '["条件A"]',
  autoCreatedFromBacklog: false,
  agentGenerated: false,
  theme: { isDevelopment: true },
  ...over,
});
const review = (kind: string, extra: Row = {}) => ({
  verdict: 'revise',
  findings: [{ index: 0, kind, problem: `問題-${kind}` }],
  proposed: ['書き直した条件'],
  ...extra,
});
const research = (block: object | string) =>
  '# 調査\n## 完了条件の点検\n```json criteria-review\n' +
  (typeof block === 'string' ? block : JSON.stringify(block)) +
  '\n```\n';

beforeEach(() => {
  row = task();
  written.length = 0;
  taskUpdate.mockClear();
  recordTransition.mockClear();
  writeTaskCriteria.mockClear();
});

describe('REVIEW_FINDING_KINDS and the researcher instruction', () => {
  it('lists the four new kinds', () => {
    for (const k of NEW_KINDS) expect(REVIEW_FINDING_KINDS as readonly string[]).toContain(k);
  });

  // buildRoleTexts researcher.output includes new kinds in ja and en
  for (const lang of ['ja', 'en'] as const) {
    it(`buildRoleTexts researcher.output includes new kinds in ${lang}`, () => {
      const out = buildRoleTexts(7, { title: 't', description: null }, lang).researcher.output;
      for (const k of NEW_KINDS) {
        const line = out.split('\n').find((l) => l.startsWith(`- ${k}:`));
        expect(line).toBeDefined();
        const m = MARKERS[lang];
        const body = line!.slice(`- ${k}: `.length);
        const [description, rest = ''] = body.split(m.rewrite);
        const [rewrite = '', afterExample = ''] = rest.split(m.example);
        // Each part must carry its own text, so dropping one cannot pass.
        expect(description.length).toBeGreaterThanOrEqual(12);
        expect(rest).not.toBe('');
        expect(rewrite.trim().length).toBeGreaterThanOrEqual(8);
        expect(afterExample.trim().length).toBeGreaterThanOrEqual(8);
        expect(line!).toContain(m.notFlagged);
      }
    });
  }
});

describe('parseCriteriaReview', () => {
  for (const k of NEW_KINDS) {
    it(`keeps a ${k} finding`, () => {
      const r = parseCriteriaReview(JSON.stringify(review(k)), 1);
      expect(r?.findings).toEqual([{ index: 0, kind: k, problem: `問題-${k}` }]);
    });
  }
  it('keeps new kinds mixed with ambiguous', () => {
    const r = parseCriteriaReview(
      JSON.stringify({
        ...review('ambiguous'),
        findings: [
          { index: 0, kind: 'ambiguous', problem: 'a' },
          { index: 0, kind: 'open_ended', problem: 'b' },
        ],
      }),
      1,
    );
    expect(r?.findings.map((f) => f.kind)).toEqual(['ambiguous', 'open_ended']);
  });
  it('drops kinds that differ only in case', () => {
    const r = parseCriteriaReview(
      JSON.stringify({
        ...review('Open_Ended'),
        findings: [{ index: 0, kind: 'Open_Ended', problem: 'x' }],
      }),
      1,
    );
    expect(r).toEqual({ verdict: 'ok', findings: [], proposed: [] });
  });
  it('keeps existing empty-findings behavior with new kinds', () => {
    expect(
      parseCriteriaReview(JSON.stringify({ verdict: 'revise', findings: [], proposed: ['x'] }), 1),
    ).toEqual({
      verdict: 'ok',
      findings: [],
      proposed: [],
    });
  });
});

describe('settleCriteriaFromResearch', () => {
  for (const k of NEW_KINDS) {
    it(`a person's task stops with the ${k} finding and the rewrite`, async () => {
      expect(await settleCriteriaFromResearch(7, research(review(k)))).toBe(true);
      expect(written[0].type).toBe('question');
      expect(written[0].body).toContain(`問題-${k}`);
      expect(written[0].body).toContain('書き直した条件');
      expect(written[0].body).toContain(LABEL_JA[k]);
      expect(written[0].body).toContain('"key": "adopt"');
      expect(writeTaskCriteria).not.toHaveBeenCalled();
    });

    it(`a system task adopts the rewrite on a ${k} finding`, async () => {
      row = task({ autoCreatedFromBacklog: true });
      expect(await settleCriteriaFromResearch(7, research(review(k)))).toBe(false);
      expect(writeTaskCriteria.mock.calls[0][1].next).toEqual({
        acceptanceCriteria: ['書き直した条件'],
      });
      expect(written).toEqual([]);
    });

    // settleCriteriaFromResearch keeps findings of each new kind
    it(`criteria_reviewed findings keep new kind names (${k})`, async () => {
      await settleCriteriaFromResearch(7, research(review(k)));
      const rec = recordTransition.mock.calls.find((c) => c[0].cause === 'criteria_reviewed')?.[0];
      expect(rec?.metadata).toMatchObject({ findings: [{ index: 0, kind: k }] });
    });
  }

  it('all criteria flagged with a new kind still offers adopt', async () => {
    row = task({ acceptanceCriteria: '["A","B"]' });
    const r = {
      verdict: 'revise',
      findings: [
        { index: 0, kind: 'open_ended', problem: 'p0' },
        { index: 1, kind: 'independent_limits', problem: 'p1' },
      ],
      proposed: ['A2', 'B2'],
    };
    expect(await settleCriteriaFromResearch(7, research(r))).toBe(true);
    expect(written[0].body).toContain('"key": "adopt"');
  });

  it('does not ask twice when the same answer is settled again', async () => {
    expect(await settleCriteriaFromResearch(7, research(review('open_ended')))).toBe(true);
    row = task({ workflowStatus: 'awaiting_question' });
    expect(await settleCriteriaFromResearch(7, research(review('open_ended')))).toBe(false);
    expect(written).toHaveLength(1);
  });

  it('does not adopt twice when the same answer is settled again', async () => {
    row = task({ autoCreatedFromBacklog: true });
    await settleCriteriaFromResearch(7, research(review('open_ended')));
    row = task({ autoCreatedFromBacklog: true, workflowStatus: 'plan_created' });
    await settleCriteriaFromResearch(7, research(review('open_ended')));
    expect(writeTaskCriteria).toHaveBeenCalledTimes(1);
  });

  it('drops an unknown kind such as foo', () => {
    const r = parseCriteriaReview(
      JSON.stringify({ ...review('foo'), findings: [{ index: 0, kind: 'foo', problem: 'x' }] }),
      1,
    );
    expect(r?.findings).toEqual([]);
  });

  it('ignores malformed review block with new kinds', async () => {
    expect(
      await settleCriteriaFromResearch(
        7,
        research('{"verdict":"revise","findings":[{"kind":"open_ended"'),
      ),
    ).toBe(false);
    expect(written).toEqual([]);
  });
});

describe('evaluation fixture', () => {
  const fx = JSON.parse(
    readFileSync(
      new URL('../../tests/fixtures/criteria-review-eval-1950.json', import.meta.url),
      'utf8',
    ),
  ) as { cases: Array<Row> };
  it('has 8 cases with a valid status', () => {
    expect(fx.cases).toHaveLength(8);
    for (const c of fx.cases) expect(['ran', 'not_run', 'unavailable']).toContain(c.status);
  });
  // The shared check, run on the real fixture and on cases that were not run.
  const checkCase = (c: Row) => {
    if (c.status === 'ran') expect(c.rawResponse).toBeTruthy();
    else {
      expect(c.rawResponse).toBeNull();
      expect(String(c.note).length).toBeGreaterThan(5);
    }
  };
  it('eval fixture accepts the real cases', () => {
    for (const c of fx.cases) checkCase(c);
  });
  it('eval fixture accepts not_run cases with a note', () => {
    for (const status of ['not_run', 'unavailable'])
      checkCase({ status, rawResponse: null, note: 'claude -p was not available' });
  });
  it('eval fixture rejects a not_run case without a reason or with a response', () => {
    expect(() => checkCase({ status: 'not_run', rawResponse: null, note: '' })).toThrow();
    expect(() =>
      checkCase({ status: 'unavailable', rawResponse: '{}', note: 'reason here' }),
    ).toThrow();
  });
});
