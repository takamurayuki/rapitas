/**
 * open-decision-recommendation-rules.test
 *
 * The rules for choosing a recommended option reach the researcher through the
 * production prompt, in both languages.
 */
import { describe, expect, test } from 'bun:test';
import {
  RECOMMENDATION_RULES,
  RECOMMENDATION_RULE_IDS,
} from './open-decision-recommendation-rules';
import { TASK_FIT_INSTRUCTION } from './task-fit';

describe('recommendation rules for open decisions', () => {
  test('every rule has a Japanese and an English line', () => {
    expect(RECOMMENDATION_RULE_IDS).toEqual([
      'constraints',
      'environment',
      'no_deferral',
      'no_idle_wait',
      'smallest_scope',
      'irreversible',
    ]);
    for (const id of RECOMMENDATION_RULE_IDS) {
      expect(RECOMMENDATION_RULES.ja).toContain(`(${id})`);
      expect(RECOMMENDATION_RULES.en).toContain(`(${id})`);
    }
  });

  // The researcher reads TASK_FIT_INSTRUCTION (workflow-researcher-context.ts); a rule that
  // is only exported and never placed in it changes nothing.
  test('the researcher instruction carries the rules next to openDecisions', () => {
    for (const lang of ['ja', 'en'] as const) {
      const text = TASK_FIT_INSTRUCTION[lang];
      expect(text).toContain(RECOMMENDATION_RULES[lang]);
      expect(text.indexOf('openDecisions:')).toBeLessThan(text.indexOf(RECOMMENDATION_RULES[lang]));
    }
  });

  test('the cases the rules came from are named by what they forbid', () => {
    const ja = RECOMMENDATION_RULES.ja;
    // 1851 / 1784: a new dependency, an install, prisma generate.
    expect(ja).toContain('新しい依存');
    expect(ja).toContain('prisma generate');
    // 1784 / 1888 / 1815: loosening the criteria, moving the cause to a follow-up, dropping a finding.
    expect(ja).toContain('完了条件を緩める');
    // 1901 / 1820 / 1777: an idle slot, a task that never starts.
    expect(ja).toContain('空いた枠');
    // 1916: the smallest option left a screen component wired to nothing.
    expect(ja).toContain('本番の入口');
    expect(RECOMMENDATION_RULES.en).toContain('production entry');
    // 1758: a merge into main.
    expect(ja).toContain('main');
  });
});
