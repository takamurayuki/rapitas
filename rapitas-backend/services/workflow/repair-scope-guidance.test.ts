/**
 * repair-scope-guidance テスト
 *
 * 差し戻しの直しの指示が「plan.md 記載外のファイルは変更しない」と書いていたため、
 * 保護パスでもないファイルの直しのたびに実装役が質問して止まった（2026-12-01〜08 に
 * 少なくとも13タスク。1732 は develop の取り込みで型が崩れた分割ファイル1件を聞いた）。
 * CLAUDE.md の規則は「保護パスだけ止まる。それ以外は直して verify.md に書く」。
 * 検証からの差し戻しと CI からの差し戻しの両方の指示がこれに従うことを固定する。
 */
import { describe, expect, test } from 'bun:test';
import { REPAIR_SCOPE_LINE } from './repair-scope-guidance';
import { buildRepairFeedbackBlock } from './verify-repair-feedback-content';

const OLD_RULE = 'plan.md 記載外のファイルは変更しない';

describe('REPAIR_SCOPE_LINE', () => {
  test('names every protected path of CLAUDE.md as the only files not to touch outside the plan', () => {
    for (const p of [
      'services/agents/verification/',
      'completion-gate',
      'phase-output-validator',
      'verify-self-repair',
      'phase-critic',
      '.github/workflows/',
      '.husky/',
      'pre-commit-check',
      'auto-fix-commit',
      'primary-guard-hook',
    ]) {
      expect(REPAIR_SCOPE_LINE).toContain(p);
    }
  });

  test('lets other files be changed without a question, recorded in verify.md', () => {
    expect(REPAIR_SCOPE_LINE).toContain('質問せずに変更');
    expect(REPAIR_SCOPE_LINE).toContain('verify.md の変更ファイルの表');
    expect(REPAIR_SCOPE_LINE).not.toContain(OLD_RULE);
  });
});

describe('verify repair feedback', () => {
  test('carries the scope line instead of the old blanket rule', () => {
    const block = buildRepairFeedbackBlock('型検査が失敗', 1, '');
    expect(block).toContain(REPAIR_SCOPE_LINE);
    expect(block).not.toContain(OLD_RULE);
  });
});
