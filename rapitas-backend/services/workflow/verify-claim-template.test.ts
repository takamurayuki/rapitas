/**
 * verify-claim-template.test
 *
 * The prefilled claim handed out with a completed self-verification job: values
 * copied from the measurement, boundaries, the criteria snapshot lookup, and the
 * join with the current claim reconciliation (task 1794).
 */
import { describe, it, expect, mock } from 'bun:test';
import { checkVerifyClaim, parseVerifyClaim } from './verify-claim';
import {
  buildFinishPayload,
  deriveRecord,
  type VerificationJobRecord,
} from './verification-job-record';

const warnMock = mock((_fields: unknown, _message: string) => {});
mock.module('../../config/logger', () => ({
  createLogger: () => ({ warn: warnMock }),
}));
const { buildClaimTemplate, renderClaimTemplate, resolveClaimTemplate } =
  await import('./verify-claim-template');

type Check = NonNullable<VerificationJobRecord['checks']>[number];

const testCheck = (over: Partial<Check> = {}): Check => ({
  name: 'test',
  ran: true,
  ok: true,
  errorCount: 0,
  passedCount: 42,
  details: '',
  ...over,
});

const job = (over: Partial<VerificationJobRecord> = {}): VerificationJobRecord => ({
  runId: 'run-1',
  taskId: 7,
  status: 'completed',
  startedAt: '2026-12-08T00:00:00.000Z',
  ok: true,
  unverifiable: false,
  revision: 'abc123',
  checks: [testCheck()],
  acceptanceCriteria: ['first', 'second'],
  ...over,
});

const noLookup = async (): Promise<VerificationJobRecord | null> => null;

/** The template string of a job, failing the test when none was produced. */
async function templateOf(record: VerificationJobRecord): Promise<string> {
  const { claimTemplate } = await resolveClaimTemplate(7, record, noLookup);
  if (claimTemplate === null) throw new Error('expected a template');
  return claimTemplate;
}

/** What an agent does with the template: paste it and fill only the blank fields. */
function fill(template: string, overall: 'success' | 'failure'): string {
  const filled = template
    .replace('"overall": ""', `"overall": "${overall}"`)
    .replaceAll('"status": ""', '"status": "met"')
    .replaceAll('"evidence": ""', '"evidence": "see test"');
  return `# 検証レポート\n\n${filled}\n\n本文: 前回 ❌ だった項目を最初に確かめた\n`;
}

describe('buildClaimTemplate', () => {
  it('copies the measurement in a fixed key order and leaves the agent fields blank', () => {
    const template = buildClaimTemplate(job(), ['first', 'second']);
    expect(Object.keys(template)).toEqual([
      'version',
      'overall',
      'runId',
      'sha',
      'tests',
      'criteria',
    ]);
    expect(template).toEqual({
      version: 1,
      overall: '',
      runId: 'run-1',
      sha: 'abc123',
      tests: { ran: true, failed: 0, passed: 42 },
      criteria: [
        { index: 1, status: '', evidence: '' },
        { index: 2, status: '', evidence: '' },
      ],
    });
  });

  it('missing test check maps to ran=false failed=0 passed=null', () => {
    expect(buildClaimTemplate(job({ checks: [] }), []).tests).toEqual({
      ran: false,
      failed: 0,
      passed: null,
    });
  });

  it('undefined passedCount maps to passed null', () => {
    const record = job({ checks: [testCheck({ passedCount: undefined })] });
    expect(buildClaimTemplate(record, []).tests.passed).toBeNull();
  });
});

describe('renderClaimTemplate', () => {
  it('empty criteria snapshot renders an empty criteria array', async () => {
    expect(await templateOf(job({ acceptanceCriteria: [] }))).toContain('"criteria": []');
  });

  it('renders valid JSON with escaped runId and sha', () => {
    const record = job({ runId: 'r"\\1', revision: 's\n```' });
    const rendered = renderClaimTemplate(buildClaimTemplate(record, ['a']));
    const parsed = JSON.parse(rendered.split('\n').slice(1, -1).join('\n'));
    expect(parsed).toMatchObject({ runId: 'r"\\1', sha: 's\n```' });
  });

  it('rendered template is parsed by parseVerifyClaim fence', async () => {
    const rendered = await templateOf(job());
    expect(rendered).not.toContain('\r');
    expect(parseVerifyClaim(fill(rendered, 'success'))).toMatchObject({
      kind: 'ok',
      claim: { runId: 'run-1', sha: 'abc123' },
    });
  });

  it('a template pasted with overall left blank is refused', async () => {
    expect(parseVerifyClaim(await templateOf(job()))).toMatchObject({ kind: 'malformed' });
  });
});

describe('join with checkVerifyClaim', () => {
  it('pasted template filled with success is accepted by checkVerifyClaim', async () => {
    const record = job();
    const verdict = checkVerifyClaim(fill(await templateOf(record), 'success'), { job: record });
    expect(verdict).toEqual({ kind: 'accepted' });
  });

  it('a no-change job template (no test run) filled with success is accepted', async () => {
    const proof = (name: string): Check => testCheck({ name, passedCount: undefined });
    const record = job({
      checks: [
        testCheck({ ran: false, passedCount: undefined }),
        proof('no-change'),
        proof('no-change-no-named-tests'),
      ],
    });
    const verdict = checkVerifyClaim(fill(await templateOf(record), 'success'), { job: record });
    expect(verdict).toEqual({ kind: 'accepted' });
  });

  it('failing job template filled with failure reconciles as failure-claim', async () => {
    const record = job({ ok: false, checks: [testCheck({ ok: false, errorCount: 2 })] });
    const verdict = checkVerifyClaim(fill(await templateOf(record), 'failure'), { job: record });
    expect(verdict).toMatchObject({ kind: 'failure-claim' });
  });
});

describe('resolveClaimTemplate', () => {
  const reused = (runId: string, from?: string, criteria?: string[]) =>
    job({ runId, reusedFromRunId: from, acceptanceCriteria: criteria });

  const chain = (records: VerificationJobRecord[]) => {
    const asked: string[] = [];
    const lookup = async (taskId: number, runId: string) => {
      asked.push(`${taskId}:${runId}`);
      return records.find((r) => r.runId === runId) ?? null;
    };
    return { asked, lookup };
  };

  it.each([
    ['unverifiable', job({ unverifiable: true }), 'unverifiable'],
    ['null revision', job({ revision: null }), 'revision-missing'],
    ['no snapshot', job({ acceptanceCriteria: undefined }), 'criteria-snapshot-missing'],
    ['running', job({ status: 'running' }), 'not-completed'],
  ])('%s yields null with a reason', async (_name, record, reason) => {
    expect(await resolveClaimTemplate(7, record, noLookup)).toEqual({
      claimTemplate: null,
      claimTemplateReason: reason,
    });
  });

  it('follows reusedFromRunId to the run that recorded the criteria', async () => {
    const { asked, lookup } = chain([
      reused('b', 'c'),
      reused('c', 'd'),
      reused('d', undefined, ['only']),
    ]);
    const result = await resolveClaimTemplate(7, reused('a', 'b'), lookup);
    expect(result.claimTemplate).toContain('"runId": "a"');
    expect(result.claimTemplate).toContain('"index": 1');
    expect(asked).toEqual(['7:b', '7:c', '7:d']);
  });

  // Task 1971 (2026-12-17): nine passing runs reused one another on unchanged code. The
  // snapshot sat ten links back, the template came back null, and the verifier could not
  // write the claim the gate demands — two rounds were spent on it.
  it('still finds the criteria behind a long chain of reuses', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `r${i}`);
    const long = chain(
      ids.map((id, i) =>
        i === ids.length - 1 ? reused(id, undefined, ['x']) : reused(id, ids[i + 1]),
      ),
    );
    const result = await resolveClaimTemplate(7, reused('a', 'r0'), long.lookup);
    expect(result.claimTemplate).toContain('"index": 1');
    expect(long.asked).toHaveLength(10);
  });

  it('stops on a cycle and at the hop limit', async () => {
    const cycle = chain([reused('b', 'a')]);
    expect(
      (await resolveClaimTemplate(7, reused('a', 'b'), cycle.lookup)).claimTemplate,
    ).toBeNull();
    expect(cycle.asked).toEqual(['7:b']);
    let asked = 0;
    const endless = async (_taskId: number, runId: string) => {
      asked += 1;
      return reused(runId, `${runId}x`);
    };
    expect((await resolveClaimTemplate(7, reused('a', 'b'), endless)).claimTemplate).toBeNull();
    expect(asked).toBe(50);
  });

  it('lookup failure yields null instead of throwing', async () => {
    const boom = async (): Promise<VerificationJobRecord | null> => {
      throw new Error('database unavailable');
    };
    warnMock.mockClear();
    expect(await resolveClaimTemplate(7, reused('a', 'b'), boom)).toEqual({
      claimTemplate: null,
      claimTemplateReason: 'criteria-snapshot-missing',
    });
    // A failed read must stay distinguishable from an old job in the log.
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock.mock.calls[0][0]).toMatchObject({ taskId: 7, runId: 'a' });
  });
});

describe('job record round trip', () => {
  it('deriveRecord carries acceptanceCriteria and reusedFromRunId from the finish payload', () => {
    const finish = buildFinishPayload(
      7,
      'run-1',
      { status: 'completed', acceptanceCriteria: ['a'], reusedFromRunId: 'run-0' },
      '2026-12-08T00:01:00.000Z',
    );
    const start = {
      runId: 'run-1',
      taskId: 7,
      fingerprint: 'f',
      processInstanceId: 'p',
      executionCodeVersion: 'v',
      startedAt: '2026-12-08T00:00:00.000Z',
    };
    const record = deriveRecord(7, 'run-1', start, JSON.parse(JSON.stringify(finish)), {
      processInstanceId: 'p',
      staleRunningMs: 1000,
    });
    expect(record).toMatchObject({ acceptanceCriteria: ['a'], reusedFromRunId: 'run-0' });
  });
});
