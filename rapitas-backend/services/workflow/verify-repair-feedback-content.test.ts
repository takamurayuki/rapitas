/**
 * verify-repair-feedback-content.test
 *
 * Pins that the repair feedback labels only FAILED tests with `Failed test`
 * (task 1699: passing lines with a file:line were reported as failures).
 */
import { describe, expect, it } from 'bun:test';
import { buildRepairFeedbackBlock } from './verify-repair-feedback-content';

describe('buildRepairFeedbackBlock failure labelling', () => {
  it('does not label passing test lines as failed', () => {
    const verify = [
      '✓ services/foo.test.ts:12 — handles empty input',
      '(pass) services/bar.test.ts:30 > works',
      'ok 3 - services/baz.test.ts:44',
      ' 24 pass',
      ' 0 fail',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).not.toContain('Failed test');
    expect(block).not.toContain('根本原因');
  });

  it('does not label a passing test whose name contains error or failed', () => {
    const verify = [
      '✓ services/p.test.ts:5 handles error responses',
      '(pass) services/q.test.ts:6 reports failed uploads',
    ].join('\n');
    expect(buildRepairFeedbackBlock('検証失敗', 1, verify)).not.toContain('Failed test');
  });

  it('labels failing lines in several runner formats', () => {
    const verify = [
      'FAIL services/a.test.ts:10 should X',
      '✗ services/b.test.ts:20 should Y',
      'not ok 2 - services/c.test.ts:30',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).toContain('Failed test: services/a.test.ts:10');
    expect(block).toContain('Failed test: services/b.test.ts:20');
    expect(block).toContain('Failed test: services/c.test.ts:30');
  });

  it('labels only the failing line when pass and fail are mixed', () => {
    const verify = [
      '✓ services/ok.test.ts:1 fine',
      '✗ services/bad.test.ts:2 broken',
      '(pass) services/ok2.test.ts:3',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).toContain('Failed test: services/bad.test.ts:2');
    expect(block).not.toContain('ok.test.ts');
    expect(block).not.toContain('ok2.test.ts');
  });

  it('labels a location whose error text is on the next line', () => {
    const verify = [
      'error: expect(received).toBe(expected)',
      '      at services/d.test.ts:55',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).toContain('Failed test: services/d.test.ts:55');
  });

  it('does not label a summary line with zero failures', () => {
    const verify = 'Ran services/e.test.ts:7 — 0 fail, 5 pass';
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).not.toContain('Failed test');
  });
});
