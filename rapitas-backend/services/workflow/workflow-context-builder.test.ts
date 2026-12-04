/**
 * Tests for workflow-context-builder.
 *
 * Verifies that buildRoleContext returns role-appropriate context, with special
 * focus on auto_verifier sharing the verifier's section-headed instruction.
 */

import { describe, expect, test, beforeEach, afterAll } from 'bun:test';
import {
  TASK,
  buildRoleContext,
  researchModeDirective,
  applyPlanModeDirective,
} from '../../tests/helpers/workflow-context-builder-fixtures';

// Cross-task lesson distillation (buildCriticLessonsSection) calls the aux-AI
// CLI (~30s per cold stream) whenever the live DB holds bounce rows — hermetic
// tests must never spawn it. With the flag off the builders return ''
// instantly, matching the empty-DB CI behaviour these tests were written for.
const ORIGINAL_CRITIC_LESSONS = process.env.RAPITAS_CRITIC_LESSONS;
process.env.RAPITAS_CRITIC_LESSONS = '0';
afterAll(() => {
  if (ORIGINAL_CRITIC_LESSONS === undefined) delete process.env.RAPITAS_CRITIC_LESSONS;
  else process.env.RAPITAS_CRITIC_LESSONS = ORIGINAL_CRITIC_LESSONS;
});

describe('buildRoleContext', () => {
  test('every workflow role receives explicit DB acceptance criteria without dropping late items', async () => {
    const criteria = [
      'Preserve the existing plan for evidence-only answers',
      'Measure retry count, elapsed time and cost',
      'Handle simultaneous answers, stops and stale questions',
    ];
    const task = {
      ...TASK,
      description: 'A brief that omits the measurable requirements',
      acceptanceCriteria: JSON.stringify(criteria),
    };
    for (const role of [
      'researcher',
      'planner',
      'implementer',
      'verifier',
      'auto_verifier',
    ] as const) {
      for (const language of ['ja', 'en'] as const) {
        const context = await buildRoleContext(1, role, task, language);
        for (const criterion of criteria) expect(context).toContain(criterion);
      }
    }
  });
  describe('auto_verifier role', () => {
    test.each([
      { name: '検証結果サマリ heading in instruction', expected: '検証結果サマリ' },
      { name: 'テスト結果 heading in instruction', expected: 'テスト結果' },
      { name: 'チェックリスト heading in instruction', expected: 'チェックリスト' },
      { name: 'task title in context', expected: TASK.title },
    ])('includes $name', async ({ expected }) => {
      const ctx = await buildRoleContext(1, 'auto_verifier', TASK);
      expect(ctx).toContain(expected);
    });
  });

  describe('verifier role', () => {
    test('includes the same 3 required section headings', async () => {
      const ctx = await buildRoleContext(1, 'verifier', TASK);
      expect(ctx).toContain('検証結果サマリ');
      expect(ctx).toContain('テスト結果');
      expect(ctx).toContain('チェックリスト');
    });
  });

  describe('auto_verifier and verifier produce equivalent instructions', () => {
    test('auto_verifier instruction text equals verifier instruction text', async () => {
      const autoCtx = await buildRoleContext(1, 'auto_verifier', TASK);
      const verifierCtx = await buildRoleContext(1, 'verifier', TASK);
      // Both roles fall through to the same code block, so their outputs must be identical.
      expect(autoCtx).toBe(verifierCtx);
    });
  });

  describe('premortem (R7)', () => {
    test('planner context mandates a プレモーテム section', async () => {
      const ctx = await buildRoleContext(1, 'planner', TASK);
      expect(ctx).toContain('## プレモーテム');
      expect(ctx).toContain('失敗原因を3つ');
    });

    test('verifier context mandates the premortem cross-check', async () => {
      const ctx = await buildRoleContext(1, 'verifier', TASK);
      expect(ctx).toContain('プレモーテム照合');
    });

    test('english planner variant carries the premortem too', async () => {
      const ctx = await buildRoleContext(1, 'planner', TASK, 'en');
      expect(ctx).toContain('Premortem (REQUIRED)');
    });
  });
});

describe('subtask-split flag alignment (RAPITAS_ENABLE_SUBTASK_SPLIT)', () => {
  const ORIGINAL_ENV = process.env.RAPITAS_ENABLE_SUBTASK_SPLIT;

  beforeEach(() => {
    delete process.env.RAPITAS_ENABLE_SUBTASK_SPLIT;
  });

  afterAll(() => {
    if (ORIGINAL_ENV === undefined) {
      delete process.env.RAPITAS_ENABLE_SUBTASK_SPLIT;
    } else {
      process.env.RAPITAS_ENABLE_SUBTASK_SPLIT = ORIGINAL_ENV;
    }
  });

  test('planner (ja) carries the split prohibition when the flag is unset (default off)', async () => {
    const ctx = await buildRoleContext(1, 'planner', TASK);
    expect(ctx).toContain('## サブタスク分割の禁止');
    expect(ctx).toContain('POST /tasks による子タスク起票');
    // Existing planner sections stay intact alongside the new directive.
    expect(ctx).toContain('## プレモーテム');
    expect(ctx).toContain('## 自己完結ルール');
  });

  test('planner (en) carries the English prohibition, without Japanese leakage', async () => {
    const ctx = await buildRoleContext(1, 'planner', TASK, 'en');
    expect(ctx).toContain('Subtask splitting is FORBIDDEN');
    expect(ctx).not.toContain('サブタスク分割の禁止');
  });

  test('planner carries NO prohibition when the flag is enabled', async () => {
    process.env.RAPITAS_ENABLE_SUBTASK_SPLIT = '1';
    const jaCtx = await buildRoleContext(1, 'planner', TASK);
    expect(jaCtx).not.toContain('## サブタスク分割の禁止');
    const enCtx = await buildRoleContext(1, 'planner', TASK, 'en');
    expect(enCtx).not.toContain('Subtask splitting is FORBIDDEN');
  });

  test('other roles are untouched by the directive', async () => {
    for (const role of ['researcher', 'implementer', 'verifier'] as const) {
      const ctx = await buildRoleContext(1, role, TASK);
      expect(ctx).not.toContain('## サブタスク分割の禁止');
    }
  });
});

describe('report style rule (emoji-free professional markdown)', () => {
  test.each(['researcher', 'planner', 'implementer', 'verifier', 'auto_verifier'])(
    '%s context carries the ja style rule',
    async (role) => {
      const ctx = await buildRoleContext(1, role as Parameters<typeof buildRoleContext>[1], TASK);
      expect(ctx).toContain('## 文体ルール');
      expect(ctx).toContain('絵文字は使用禁止');
      expect(ctx).toContain('横スクロールなしで全列が見える');
      // Changed-files reporting is qualitative: table of file/kind/summary,
      // never +N/-N line deltas.
      expect(ctx).toContain('行数・差分数値（+N/-N）は記載しない');
      // Machine-first priority clause + figure-first presentation layer.
      expect(ctx).toContain('正確性と機械可読性が最優先');
      expect(ctx).toContain('図表ファースト');
      expect(ctx).toContain('図と表が矛盾する場合は表が正');
      expect(ctx).toContain('```mermaid');
    },
  );

  test('en variant carries the en style rule', async () => {
    const ctx = await buildRoleContext(1, 'verifier', TASK, 'en');
    expect(ctx).toContain('## Style rules');
    expect(ctx).toContain('Emoji are forbidden');
    expect(ctx).toContain('prioritize AI comprehension');
    expect(ctx).toContain('Figure-first');
  });

  test('verifier verdict-marker vocabulary is unchanged by the style rule', async () => {
    const ctx = await buildRoleContext(1, 'verifier', TASK);
    // The machine-parsed phrases must still be present verbatim.
    expect(ctx).toContain('✅ 検証成功 / ❌ 検証失敗 / ⚠️ 一部失敗');
    expect(ctx).toContain('`**❌ 検証失敗**`');
  });
});

describe('report hygiene rules (round 7 audit fixes)', () => {
  test('verifier carries the machine-gate output discipline', async () => {
    const ctx = await buildRoleContext(1, 'verifier', TASK);
    expect(ctx).toContain('### 出力規律（機械ゲート互換 — 厳守）');
    expect(ctx).toContain('タスク種別（軽量・マージ・競合解消・サブタスク）を問わず');
    expect(ctx).toContain('言い換えは禁止');
    expect(ctx).toContain('偽陽性検証');
    // Task 1542: counts and RED history may be written honestly while a matching
    // json:verify-claim backs them, so the old "do not write summary lines" ban is gone.
    expect(ctx).not.toContain('数値集計行を本文に書かない');
    expect(ctx).toContain('json:verify-claim');
    expect(ctx).toContain('正直に書いてかまいません');
    expect(ctx).toContain('`| +追加 | -削除 |`');
  });

  test('en verifier carries the output discipline too', async () => {
    const ctx = await buildRoleContext(1, 'verifier', TASK, 'en');
    expect(ctx).toContain('### Output discipline (machine-gate compatibility — strict)');
    expect(ctx).toContain('deliberate-RED');
    expect(ctx).toContain('json:verify-claim');
    expect(ctx).toContain('honestly write');
    expect(ctx).not.toContain('do NOT write numeric summary lines');
  });

  test('lightweight verifier keeps the machine-parsed チェックリスト消化状況 heading', async () => {
    // taskId 1 has no plan.md → the no-plan replacement applies. The heading must
    // keep the チェックリスト substring the section validator scans for.
    const ctx = await buildRoleContext(1, 'verifier', TASK);
    expect(ctx).toContain('## チェックリスト消化状況 (計画なしタスク:');
    expect(ctx).not.toContain('## 要件の充足状況');
  });

  test('planner carries the self-containment rule and the fact-form premortem note', async () => {
    const ctx = await buildRoleContext(1, 'planner', TASK);
    expect(ctx).toContain('## 自己完結ルール');
    expect(ctx).toContain('「research.md の選択肢A」');
    expect(ctx).toContain('修正除去でRED→復元でGREENを確認');
  });

  test('researcher forbids template placeholder residue and uses 類似機能', async () => {
    const ctx = await buildRoleContext(1, 'researcher', TASK);
    expect(ctx).toContain('プレースホルダ説明を見出しや本文に残さない');
    expect(ctx).toContain('類似機能の有無');
    expect(ctx).not.toContain('類似実装の有無');
  });

  test('style rule carries negative examples, verdict vocabulary lock, and deixis ban', async () => {
    const ctx = await buildRoleContext(1, 'implementer', TASK);
    expect(ctx).toContain('負例（書いてはならない形）');
    expect(ctx).toContain('「合格」「条件付き合格」「不合格」等への言い換えは禁止');
    expect(ctx).toContain('指示語（「上記」「前述」「これ」）で他セクションを参照しない');
  });
});

describe('researchModeDirective', () => {
  test('lightweight declares no plan phase and demands implementation-ready research', () => {
    const d = researchModeDirective('lightweight', 'ja');
    expect(d).toContain('軽量');
    expect(d).toContain('計画(plan)フェーズはありません');
  });

  test('standard / comprehensive declare a following plan phase', () => {
    expect(researchModeDirective('standard', 'ja')).toContain('計画(plan)フェーズ');
    expect(researchModeDirective('comprehensive', 'ja')).toContain('計画(plan)フェーズ');
  });

  test('english variants', () => {
    expect(researchModeDirective('lightweight', 'en')).toContain('no planning phase');
    expect(researchModeDirective('standard', 'en')).toContain('planning phase will run');
  });
});

describe('applyPlanModeDirective', () => {
  test('implementer without a plan gets the plan-less directive prepended', () => {
    const out = applyPlanModeDirective('implementer', 'BASE PROMPT', false);
    expect(out.startsWith('## 実行モード: 調査→実装→検証（plan.md なし）')).toBe(true);
    expect(out).toContain('plan.md を新規作成・保存しないでください');
    expect(out.endsWith('BASE PROMPT')).toBe(true);
  });

  test('implementer with a plan gets the with-plan directive prepended', () => {
    const out = applyPlanModeDirective('implementer', 'BASE PROMPT', true);
    expect(out.startsWith('## 実行モード: 計画あり（plan.md）')).toBe(true);
    expect(out).toContain('承認済みの plan.md');
    expect(out).not.toContain('plan.md を新規作成・保存しないでください');
  });

  test('verifier without a plan gets the plan-less verifier directive prepended', () => {
    const out = applyPlanModeDirective('verifier', 'BASE PROMPT', false);
    expect(out).toContain('検証の基準は **タスク要件と research.md** です');
  });

  test('verifier with a plan gets the with-plan verifier directive prepended', () => {
    const out = applyPlanModeDirective('verifier', 'BASE PROMPT', true);
    expect(out).toContain('plan.md のチェックリストと実装結果を照合して検証');
  });

  test('every other role (researcher/planner/auto_verifier) is left unchanged', () => {
    for (const role of ['researcher', 'planner', 'auto_verifier']) {
      expect(applyPlanModeDirective(role, 'BASE PROMPT', true)).toBe('BASE PROMPT');
      expect(applyPlanModeDirective(role, 'BASE PROMPT', false)).toBe('BASE PROMPT');
    }
  });
});
