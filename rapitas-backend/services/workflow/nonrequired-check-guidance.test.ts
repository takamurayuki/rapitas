/**
 * nonrequired-check-guidance.test
 *
 * Task 1729: the verifier (ja/en) and the CI-repair round are told to judge with
 * required checks only and to write other failures as concerns.
 */
import { describe, expect, test } from 'bun:test';
import {
  VERDICT_SCOPE_GUIDANCE_EN,
  VERDICT_SCOPE_GUIDANCE_JA,
} from './verify-verdict-scope-guidance';
import { buildCiRepairJudgeSection } from './ci-repair-round/judge-section';
import { CI_REPAIR_WORKTREE_GUIDANCE } from './ci-repair-guidance';
import { buildRoleTexts } from './workflow-role-prompts';

const SHA = 'a'.repeat(40);

describe('検証役の指示', () => {
  test.each([
    [
      'ja',
      VERDICT_SCOPE_GUIDANCE_JA,
      ['必須の検査だけ', '懸念', '`overall`', '➖ 対象外', '免除しません'],
      '完了条件に対応しない必須でない CI の検査の失敗では `overall` を `failure` にしません',
      '必須の検査が失敗している場合',
    ],
    [
      'en',
      VERDICT_SCOPE_GUIDANCE_EN,
      ['required checks only', 'concern', '`overall`', '➖ N/A', 'never exempt'],
      'A failing non-required CI check that does not correspond to an acceptance criterion never sets `overall` to `failure`',
      'a required check is failing',
    ],
  ] as const)('%s は必須の検査だけで判定させる', (language, scope, words, overallRule, prRule) => {
    for (const word of [...words, '.github/quality-gates.json']) expect(scope).toContain(word);
    const prompts = JSON.stringify(buildRoleTexts(1, { title: 't', description: null }, language));
    expect(prompts).toContain(overallRule);
    expect(prompts).toContain(prRule);
  });

  test.each([
    ['ja', '完了条件に対応する失敗は、必須でない検査でも全体判定と `overall` を失敗にします'],
    [
      'en',
      'A failure corresponding to an acceptance criterion must fail both the verdict and `overall`, even for a non-required check',
    ],
  ] as const)('%s は完了条件の失敗を非必須CIでも免除しない', (language, rule) => {
    const scope = language === 'ja' ? VERDICT_SCOPE_GUIDANCE_JA : VERDICT_SCOPE_GUIDANCE_EN;
    expect(scope).toContain(rule);
    const prompts = buildRoleTexts(1, { title: 't', description: null }, language);
    expect(JSON.stringify(prompts)).toContain(rule);
  });
});

describe('CI 修正の回の指示', () => {
  test.each(['pushed', 'no_diff'] as const)('%s の節に規則がある', (kind) => {
    const section = buildCiRepairJudgeSection({ kind, sha: SHA }, SHA);
    expect(section).toContain('required checks only');
    expect(section).toContain('as a concern');
    expect(section).toContain('does not correspond to an acceptance criterion');
    expect(section).toContain('must fail both the verdict and `overall`');
  });

  test('実装担当の指示に規則がある', () => {
    expect(CI_REPAIR_WORKTREE_GUIDANCE).toContain('必須の検査だけ');
    expect(CI_REPAIR_WORKTREE_GUIDANCE).toContain('懸念として書く');
    expect(CI_REPAIR_WORKTREE_GUIDANCE).toContain('完了条件に対応しない');
    expect(CI_REPAIR_WORKTREE_GUIDANCE).toContain(
      '完了条件に対応する失敗は必須でない検査でも修正対象',
    );
  });
});
