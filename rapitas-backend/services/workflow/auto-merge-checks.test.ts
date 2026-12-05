/**
 * auto-merge-checks.test
 *
 * Coverage for the pure aggregate-state evaluator (evaluateAutoMergeChecks)
 * and the env-overridable blocking-check set (blockingChecks). The `gh` CLI
 * readers are covered by auto-merge-checks.readers.test.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach } from 'bun:test';
import { blockingChecks, evaluateAutoMergeChecks } from './auto-merge-checks';
import { QUALITY_GATES_FILE } from './quality-gates-definition';

beforeEach(() => {
  delete process.env.RAPITAS_AUTOMERGE_CHECKS;
});

describe('blockingChecks', () => {
  it('returns the gates-file default set when the env var is unset', () => {
    const set = blockingChecks();
    expect(set?.has('Test Backend')).toBe(true);
    expect(set?.has('Lint Code')).toBe(true);
    expect(set?.has('Quick Build Check')).toBe(true);
  });

  it('includes CodeQL and the HACK/FIXME ceiling as blocking checks (task 950)', () => {
    const set = blockingChecks();
    expect(set?.has('CodeQL Analysis (javascript)')).toBe(true);
    // The typescript leg was dropped: the javascript leg already analyses TypeScript.
    expect(set?.has('CodeQL Analysis (typescript)')).toBe(false);
    expect(set?.has('Enforce HACK/FIXME ceilings (ADR-0004)')).toBe(true);
  });

  it('#1410: the default set is exactly the required + conditional entries of quality-gates.json', () => {
    const gates = JSON.parse(readFileSync(QUALITY_GATES_FILE, 'utf8')) as {
      checks: { name: string; mode: string }[];
    };
    const expected = gates.checks.filter((c) => c.mode !== 'advisory').map((c) => c.name);
    expect(blockingChecks()).toEqual(new Set(expected));
  });

  it('#1410: blocks on everything branch protection requires, and never on advisory checks', () => {
    const set = blockingChecks();
    for (const name of [
      'Build (windows-latest)',
      'Build (macos-latest)',
      'Check Rust Code (Windows)',
      'Dependency Security Check',
      'NPM Security Audit',
      'Rust Security Audit',
      // Promoted to required on 2026-11-03 (25/25 green on the last 25 merged PRs).
      'Route Regression',
      'Frozen Install Verification',
    ]) {
      expect(set?.has(name)).toBe(true);
    }
    expect(set?.has('Full Suite (Advisory)')).toBe(false);
    // Advisory since 2026-11-03, matching the workflow's own continue-on-error.
    expect(set?.has('Lint Markdown files')).toBe(false);
  });

  it('parses a comma-separated RAPITAS_AUTOMERGE_CHECKS override', () => {
    process.env.RAPITAS_AUTOMERGE_CHECKS = 'Foo, Bar,Baz';
    const set = blockingChecks();
    expect(set).toEqual(new Set(['Foo', 'Bar', 'Baz']));
  });

  it('trims whitespace and drops empty entries from the override', () => {
    process.env.RAPITAS_AUTOMERGE_CHECKS = ' Foo ,, Bar ,  ';
    const set = blockingChecks();
    expect(set).toEqual(new Set(['Foo', 'Bar']));
  });

  it('an override of only whitespace/commas yields an empty set (not the default)', () => {
    process.env.RAPITAS_AUTOMERGE_CHECKS = ' , , ';
    const set = blockingChecks();
    expect(set?.size).toBe(0);
  });
});

describe('evaluateAutoMergeChecks', () => {
  const blocking = new Set(['Test Backend', 'Lint Code']);

  it('returns "unknown" when none of the blocking checks are present', () => {
    const result = evaluateAutoMergeChecks([{ name: 'Bundle Size', bucket: 'pass' }], blocking);
    expect(result).toBe('unknown');
  });

  it('returns "unknown" for an empty checks array', () => {
    expect(evaluateAutoMergeChecks([], blocking)).toBe('unknown');
  });

  it('returns "pass" when every relevant blocking check passed', () => {
    const result = evaluateAutoMergeChecks(
      [
        { name: 'Test Backend', bucket: 'pass' },
        { name: 'Lint Code', bucket: 'pass' },
        { name: 'Bundle Size', bucket: 'fail' }, // advisory, ignored
      ],
      blocking,
    );
    expect(result).toBe('pass');
  });

  it('treats a "skipping" bucket as passing (not a failure)', () => {
    const result = evaluateAutoMergeChecks(
      [{ name: 'Test Backend', bucket: 'skipping' }],
      blocking,
    );
    expect(result).toBe('pass');
  });

  it('returns "fail" when any relevant blocking check failed', () => {
    const result = evaluateAutoMergeChecks(
      [
        { name: 'Test Backend', bucket: 'fail' },
        { name: 'Lint Code', bucket: 'pending' },
      ],
      blocking,
    );
    expect(result).toBe('fail');
  });

  it('returns "fail" when any relevant blocking check was cancelled', () => {
    const result = evaluateAutoMergeChecks([{ name: 'Test Backend', bucket: 'cancel' }], blocking);
    expect(result).toBe('fail');
  });

  it('fail takes precedence over pending when both are present', () => {
    const result = evaluateAutoMergeChecks(
      [
        { name: 'Test Backend', bucket: 'pending' },
        { name: 'Lint Code', bucket: 'fail' },
      ],
      blocking,
    );
    expect(result).toBe('fail');
  });

  it('returns "pending" when a blocking check is still running and none failed', () => {
    const result = evaluateAutoMergeChecks(
      [
        { name: 'Test Backend', bucket: 'pass' },
        { name: 'Lint Code', bucket: 'pending' },
      ],
      blocking,
    );
    expect(result).toBe('pending');
  });

  it('returns "fail" when CodeQL Analysis or the HACK/FIXME ceiling fails (task 950)', () => {
    const realBlocking = blockingChecks() ?? new Set<string>();
    const result = evaluateAutoMergeChecks(
      [
        { name: 'Lint Code', bucket: 'pass' },
        { name: 'CodeQL Analysis (javascript)', bucket: 'fail' },
        { name: 'Enforce HACK/FIXME ceilings (ADR-0004)', bucket: 'pass' },
      ],
      realBlocking,
    );
    expect(result).toBe('fail');
  });
});
