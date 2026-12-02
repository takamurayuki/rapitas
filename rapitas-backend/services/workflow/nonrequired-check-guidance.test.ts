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
      '必須でない CI の検査の失敗では `overall` を `failure` にしません',
      '必須の検査が失敗している場合',
    ],
    [
      'en',
      VERDICT_SCOPE_GUIDANCE_EN,
      ['required checks only', 'concern', '`overall`', '➖ N/A', 'never exempt'],
      'A failing non-required CI check never sets `overall` to `failure`',
      'a required check is failing',
    ],
  ] as const)('%s は必須の検査だけで判定させる', (language, scope, words, overallRule, prRule) => {
    for (const word of [...words, '.github/quality-gates.json']) expect(scope).toContain(word);
    const prompts = JSON.stringify(buildRoleTexts(1, { title: 't', description: null }, language));
    expect(prompts).toContain(overallRule);
    expect(prompts).toContain(prRule);
  });
});

describe('CI 修正の回の指示', () => {
  test.each(['pushed', 'no_diff'] as const)('%s の節に規則がある', (kind) => {
    const section = buildCiRepairJudgeSection({ kind, sha: SHA }, SHA);
    expect(section).toContain('required checks only');
    expect(section).toContain('as a concern');
  });

  test('実装担当の指示に規則がある', () => {
    expect(CI_REPAIR_WORKTREE_GUIDANCE).toContain('必須の検査だけ');
    expect(CI_REPAIR_WORKTREE_GUIDANCE).toContain('懸念として書く');
  });
});
