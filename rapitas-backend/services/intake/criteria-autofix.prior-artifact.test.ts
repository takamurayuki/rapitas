/**
 * criteria-autofix.prior-artifact.test
 *
 * The prior_artifact rule (task 2183): a criterion that names only research.md
 * or plan.md as where something is written is rewritten to also accept
 * verify.md, and the rewrite is recorded under that rule name.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
let row: Row | null = null;
mock.module('../../config', () => ({
  prisma: { task: { findUnique: async () => row, update: async () => ({}) } },
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('../workflow/transition-recorder', () => ({ recordTransition }));
const writeTaskCriteria = mock(async (_db: unknown, _input: Record<string, unknown>) => ({
  ok: true,
  revision: 'rev-after',
}));
mock.module('../task/task-criteria-write', () => ({ writeTaskCriteria }));
// The gate's other steps are stubbed so ensureIntakeReady reaches the rule layer.
const quality = { ...(await import('./spec-quality-checker')) };
mock.module('./spec-quality-checker', () => ({
  ...quality,
  checkSpecQuality: () => ({ isAdequate: true, score: 100, missing: [] }),
}));
const contamination = { ...(await import('./intake-contamination')) };
mock.module('./intake-contamination', () => ({
  ...contamination,
  findLiftedCriteria: async () => [],
}));
const required = { ...(await import('./intake-required-spec')) };
mock.module('./intake-required-spec', () => ({
  ...required,
  holdForRequiredSpec: async () => false,
}));

const { autoFixCriteria } = await import('./criteria-autofix');
const { namesPriorArtifactOnly, rewritePriorArtifact, priorArtifactSuggestion } =
  await import('./prior-artifact-rule');
const { ensureIntakeReady } = await import('./intake-gate');

const fix = (...criteria: string[]) =>
  autoFixCriteria({
    title: 'ログに理由を残す',
    description: null,
    deliverable: 'pr',
    acceptanceCriteria: criteria,
    scanNamedTests: () => ({ names: [], rejected: [] }),
  });

beforeEach(() => {
  writeTaskCriteria.mockClear();
  recordTransition.mockClear();
});

describe('prior_artifact auto fix', () => {
  it('scene3 prior_artifact: research.md becomes research.md か verify.md', () => {
    const result = fix('research.md に原因の表がある');
    expect(result.acceptanceCriteria).toEqual(['research.md か verify.md に原因の表がある']);
    expect(result.changes.map((c) => c.rule)).toEqual(['prior_artifact']);
  });

  it('plan.md rewrite: plan.md becomes plan.md か verify.md', () => {
    expect(fix('plan.md に手順が書かれている').acceptanceCriteria).toEqual([
      'plan.md か verify.md に手順が書かれている',
    ]);
  });

  it('scene4 both named: nothing is rewritten', () => {
    const text = 'research.md と verify.md に原因の表がある';
    expect(fix(text)).toEqual({ acceptanceCriteria: [text], changes: [] });
    expect(namesPriorArtifactOnly(text)).toBe(false);
  });

  it('quoted artifact untouched: a name inside 「」 is neither judged nor rewritten', () => {
    const text = '「research.md に原因の表がある」という文を条件の例として docs に載せる';
    expect(namesPriorArtifactOnly(text)).toBe(false);
    expect(fix(text).changes).toEqual([]);
  });

  it('autofix is idempotent: a second run changes nothing', () => {
    const once = fix('research.md に原因の表がある').acceptanceCriteria;
    expect(fix(...once)).toEqual({ acceptanceCriteria: once, changes: [] });
  });

  it('inserts once after the last unquoted name when several are named', () => {
    expect(fix('research.md と plan.md に表がある').acceptanceCriteria).toEqual([
      'research.md と plan.md か verify.md に表がある',
    ]);
  });

  it('empty criteria no crash: no criteria and a blank text hit nothing', () => {
    expect(fix().changes).toEqual([]);
    expect(namesPriorArtifactOnly('')).toBe(false);
  });
});

describe('artifact name boundaries (task 2192)', () => {
  const untouched = (text: string) => {
    expect(namesPriorArtifactOnly(text)).toBe(false);
    expect(fix(text)).toEqual({ acceptanceCriteria: [text], changes: [] });
  };

  it('does not treat release-plan.md as plan.md', () => {
    untouched('docs/release-plan.md に手順の表が追加されている');
  });

  it('does not treat release-research.md as research.md', () => {
    untouched('docs/release-research.md に調査の表が追加されている');
  });

  it('requires a boundary before the artifact name', () => {
    untouched('my-plan.md に手順がある');
    untouched('plan_v2plan.md に手順がある');
  });

  it('still rewrites a path-qualified plan.md', () => {
    expect(fix('docs/plan.md に手順がある').acceptanceCriteria).toEqual([
      'docs/plan.md か verify.md に手順がある',
    ]);
  });

  it('still rewrites a name next to brackets and Japanese text', () => {
    expect(fix('（plan.md）に手順がある').acceptanceCriteria).toEqual([
      '（plan.md か verify.md）に手順がある',
    ]);
  });

  it('requires a boundary after the artifact name', () => {
    untouched('plan.md.bak に手順がある');
    untouched('plan.mdx に手順がある');
  });

  it('treats a trailing period as punctuation', () => {
    expect(fix('手順は plan.md。').acceptanceCriteria).toEqual(['手順は plan.md か verify.md。']);
    expect(fix('手順は plan.md.').acceptanceCriteria).toEqual(['手順は plan.md か verify.md.']);
  });

  it('release-verify.md does not suppress the rewrite', () => {
    expect(
      fix('plan.md に手順があり docs/release-verify.md も更新する').acceptanceCriteria,
    ).toEqual(['plan.md か verify.md に手順があり docs/release-verify.md も更新する']);
  });

  it('inserts after the real artifact, not the alias', () => {
    expect(fix('release-plan.md と plan.md に表がある').acceptanceCriteria).toEqual([
      'release-plan.md と plan.md か verify.md に表がある',
    ]);
  });

  it('inserts at the match index, not lastIndexOf', () => {
    expect(fix('plan.md と release-plan.md に表がある').acceptanceCriteria).toEqual([
      'plan.md か verify.md と release-plan.md に表がある',
    ]);
  });

  it('returns empty text unchanged', () => {
    expect(rewritePriorArtifact('')).toBe('');
  });

  it('autoFixCriteria leaves docs/release-plan.md criteria unchanged', () => {
    expect(fix('docs/release-plan.md に手順の表が追加されている').changes).toEqual([]);
  });

  it('does not advise plan.md か verify.md for release-plan.md', () => {
    expect(priorArtifactSuggestion('docs/release-plan.md に手順の表がある')).toBeNull();
    expect(priorArtifactSuggestion('plan.md に表がある')).toBe(
      '「plan.md か verify.md に」と書いてください。',
    );
  });
});

describe('criteria_auto_fixed records prior_artifact', () => {
  it('writes the rewrite and records the rule name through the intake gate', async () => {
    row = {
      id: 7,
      title: 'ログに理由を残す',
      description: null,
      workflowStatus: 'draft',
      deliverable: 'pr',
      acceptanceCriteria: '["research.md に原因の表がある"]',
      theme: { isDevelopment: true },
    };
    expect((await ensureIntakeReady(7)).status).toBe('ready');
    expect(writeTaskCriteria).toHaveBeenCalledTimes(1);
    expect(writeTaskCriteria.mock.calls[0][1].next).toEqual({
      acceptanceCriteria: ['research.md か verify.md に原因の表がある'],
    });
    expect(recordTransition.mock.calls[0][0]).toMatchObject({
      cause: 'criteria_auto_fixed',
      metadata: { changes: [{ rule: 'prior_artifact' }] },
    });
  });

  it('writes nothing through the intake gate for docs/release-plan.md (task 2192)', async () => {
    row = {
      id: 8,
      title: 'ログに理由を残す',
      description: null,
      workflowStatus: 'draft',
      deliverable: 'pr',
      acceptanceCriteria: '["docs/release-plan.md に手順の表が追加されている"]',
      theme: { isDevelopment: true },
    };
    await ensureIntakeReady(8);
    expect(writeTaskCriteria).not.toHaveBeenCalled();
  });

  it('rewrites an already rewritten criterion zero more times', () => {
    const once = 'plan.md か verify.md に手順がある';
    expect(fix(once)).toEqual({ acceptanceCriteria: [once], changes: [] });
  });
});
