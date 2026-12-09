/**
 * bounce-group-rules.test
 *
 * Case table over task 1819's real examples, plus the unclassified, broken and
 * negated inputs the rules must not misread.
 */
import { describe, expect, test } from 'bun:test';
import {
  BOUNCE_CAUSES,
  HUMAN_OVERRIDDEN_TRANSITIONS,
  classifyBounce,
  isBounceRow,
} from './bounce-group-rules';
import { GROUP_EXAMPLES } from './bounce-group-rules.fixture';

const verify = (reason: string, id = 1) =>
  classifyBounce({ id, cause: 'verify_repair', meta: { reason } });
const revision = (instruction: string, routingReason?: string) =>
  classifyBounce({ id: 1, cause: 'plan_revision_requested', meta: { instruction, routingReason } });

describe('task 1819 examples', () => {
  test('covers every group with at least three examples', () => {
    const counts = new Map<string, number>();
    for (const e of GROUP_EXAMPLES) counts.set(e.group, (counts.get(e.group) ?? 0) + 1);
    expect([...counts.keys()].sort()).toEqual([
      'environment',
      'handover',
      'implementation',
      'report',
      'spec',
      'unclassified',
    ]);
    for (const n of counts.values()) expect(n).toBeGreaterThanOrEqual(3);
  });

  test.each(GROUP_EXAMPLES.map((e) => [e.id, e.group, e] as const))(
    '#%i is %s',
    (_id, group, example) => {
      expect(classifyBounce(example).group).toBe(group);
    },
  );
});

describe('human override', () => {
  test('keeps the rule verdict and only changes the listed transition', () => {
    const example = GROUP_EXAMPLES.find((e) => e.id === 29879)!;

    expect(classifyBounce(example)).toEqual({
      group: 'unclassified',
      ruleGroup: 'environment',
      overridden: true,
    });
  });

  test('the same record shape under another id follows the rules', () => {
    const example = GROUP_EXAMPLES.find((e) => e.id === 29879)!;

    expect(classifyBounce({ ...example, id: 99999 })).toEqual({
      group: 'environment',
      ruleGroup: 'environment',
      overridden: false,
    });
  });

  test('lists exactly one transition with its source and reason', () => {
    expect([...HUMAN_OVERRIDDEN_TRANSITIONS.keys()]).toEqual([29879]);
    const entry = HUMAN_OVERRIDDEN_TRANSITIONS.get(29879)!;
    expect(entry.source).toContain('1819');
    expect(entry.reason.length).toBeGreaterThan(10);
  });
});

describe('unclassified, broken and negated input', () => {
  test('returns unclassified when there is no reason text', () => {
    expect(classifyBounce({ id: 1, cause: 'verify_repair', meta: {} }).group).toBe('unclassified');
    expect(revision('').group).toBe('unclassified');
  });

  test('survives metadata of the wrong types', () => {
    const broken = { reason: 42, instruction: ['x'], findings: '{not json', routingReason: 7 };

    expect(classifyBounce({ id: 1, cause: 'verify_repair', meta: broken }).group).toBe(
      'unclassified',
    );
  });

  test('returns unclassified for wording no rule knows', () => {
    expect(verify('something else happened').group).toBe('unclassified');
    expect(revision('見出しを直してください').group).toBe('unclassified');
  });

  test('does not match a negated word', () => {
    const head = 'verify.md claims failure and the measured job failed too; repair is required. ';

    expect(verify(`${head}未達: «A | ❌ | cancelled はなかった»`).group).toBe('implementation');
    expect(verify(`${head}未達: «A | ❌ | 最新試行は cancelled»`).group).toBe('environment');
  });

  test('keeps a missing test as the finding itself', () => {
    const head = 'verify.md claims failure and the measured job failed too; repair is required. ';

    expect(verify(`${head}未達: «A | ❌ | テストがない»`).group).toBe('implementation');
  });

  test('a gating diff-review finding wins over tests-not-run', () => {
    const meta = {
      reason: 'verify-claim tests-not-run: job x has no passing, attributed test run (ran=false)',
      findings: JSON.stringify([{ severity: 'major', gating: true }]),
    };

    expect(classifyBounce({ id: 1, cause: 'verify_repair', meta }).group).toBe('implementation');
  });
});

describe('fixed headlines of earlier weeks', () => {
  test('reads the old failed-verdict headline like a claimed failure', () => {
    expect(
      verify('verify.md explicitly reports a failed or partial overall verdict; repair').group,
    ).toBe('implementation');
  });

  test('reads a self-contradicting report as a report mistake', () => {
    expect(verify('verify.md self-contradicts: claims all tests pass while body').group).toBe(
      'report',
    );
  });
});

describe('isBounceRow', () => {
  test('counts the two bounce causes and only stopped follow-ups', () => {
    expect(BOUNCE_CAUSES).toEqual(['verify_repair', 'plan_revision_requested']);
    expect(isBounceRow('verify_repair', {})).toBe(true);
    expect(isBounceRow('plan_revision_requested', {})).toBe(true);
    expect(isBounceRow('adversarial_review_follow_up', { outcome: 'stopped' })).toBe(true);
    expect(isBounceRow('adversarial_review_follow_up', { outcome: 'passed' })).toBe(false);
    expect(isBounceRow('adversarial_review_follow_up', {})).toBe(false);
    expect(isBounceRow('ci_repair', {})).toBe(false);
  });

  test('a stopped follow-up is an implementation defect', () => {
    const meta = { outcome: 'stopped', followUp: { reasons: ['受入基準1: [major] 欠陥'] } };

    expect(classifyBounce({ id: 1, cause: 'adversarial_review_follow_up', meta }).group).toBe(
      'implementation',
    );
  });
});
