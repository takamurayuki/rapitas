/**
 * repair-risk-tactic-section.out-of-plan.test
 *
 * The high-risk tactic told implementers "no out-of-plan files" and planners to
 * declare files outside the change table off-limits. The base implementer prompt
 * says the opposite: change a needed file outside plan.md and record it in
 * verify.md. Tasks that bounced the most got the strictest rule, stopped on every
 * new file, and bounced more (1554 and 1575, 2026-11-29). The tactic must keep the
 * intent (no silent scope growth) without forbidding a needed file.
 */
import { describe, expect, test } from 'bun:test';
import { TACTIC_TEXT } from './repair-risk-tactic-section';

const constraints = (lang: 'ja' | 'en') => TACTIC_TEXT[lang].constraints;

describe('high-risk constraint tactic and out-of-plan files', () => {
  test('the Japanese implement and plan tactics do not forbid a needed file outside the plan', () => {
    expect(constraints('ja').implement).not.toContain('計画外ファイルの変更');
    expect(constraints('ja').plan).not.toContain('触らないこと');
    expect(constraints('ja').implement).toContain('verify.md');
  });

  test('the English implement and plan tactics do not forbid a needed file outside the plan', () => {
    expect(constraints('en').implement).not.toContain('no out-of-plan files');
    expect(constraints('en').plan).not.toContain('off-limits');
    expect(constraints('en').implement).toContain('verify.md');
  });

  test('the tactics still forbid silent criteria narrowing and gap-hiding mocks', () => {
    expect(constraints('ja').implement).toContain('受入条件の無言縮小');
    expect(constraints('en').implement).toContain('no silent narrowing of criteria');
  });
});
