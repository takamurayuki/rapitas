/**
 * Tests for workflow-context-builder's injected sections: file-size warnings,
 * context metrics and budget, and the previous verify round.
 */

import { describe, expect, test, beforeAll, beforeEach, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLAN_TASK_ID,
  REVERIFY_TASK_ID,
  TASK,
  sentinels,
  recordContextMetricsSpy,
  buildRoleContext,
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

describe('file-size awareness (task 600)', () => {
  test('no plan.md (taskId 1) → no file-size awareness section', async () => {
    const ctx = await buildRoleContext(1, 'implementer', TASK);
    expect(ctx).not.toContain('変更対象ファイルの行数状況');
  });

  describe('plan.md referencing an over-limit file (positive path)', () => {
    let fixtureRoot: string;
    let prevEnv: string | undefined;

    beforeAll(() => {
      // Fixture repo with one 700-line file; RAPITAS_FILE_SIZE_REPO_ROOT points
      // the section builder at it because buildRoleContext cannot pass repoRoot.
      fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'ctx-fsize-'));
      const abs = path.join(fixtureRoot, 'services', 'workflow', 'huge-service.ts');
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, 'const x = 1;\n'.repeat(700));
      prevEnv = process.env.RAPITAS_FILE_SIZE_REPO_ROOT;
      process.env.RAPITAS_FILE_SIZE_REPO_ROOT = fixtureRoot;
      sentinels.plan = [
        '# 実装計画',
        '',
        '## 変更予定ファイル',
        '',
        '| ファイル | 種別 |',
        '|---|---|',
        '| `services/workflow/huge-service.ts` | 変更 |',
      ].join('\n');
    });

    afterAll(() => {
      if (prevEnv === undefined) delete process.env.RAPITAS_FILE_SIZE_REPO_ROOT;
      else process.env.RAPITAS_FILE_SIZE_REPO_ROOT = prevEnv;
      sentinels.plan = null;
      rmSync(fixtureRoot, { recursive: true, force: true });
    });

    test('implementer context contains the section with path, measured lines and severity', async () => {
      const ctx = await buildRoleContext(PLAN_TASK_ID, 'implementer', TASK);
      expect(ctx).toContain('変更対象ファイルの行数状況');
      expect(ctx).toContain('services/workflow/huge-service.ts');
      expect(ctx).toContain('現在 700 行で hard 上限(500行)を既に超過');
      // The with-plan path really ran: the plan body itself is in the context.
      expect(ctx).toContain('# 実装計画');
    });

    test('warning section precedes the plan body (visible before coding starts)', async () => {
      const ctx = await buildRoleContext(PLAN_TASK_ID, 'implementer', TASK);
      const sectionAt = ctx.indexOf('変更対象ファイルの行数状況');
      const planAt = ctx.indexOf('# 実装計画');
      expect(sectionAt).toBeGreaterThan(-1);
      expect(planAt).toBeGreaterThan(-1);
      expect(sectionAt).toBeLessThan(planAt);
    });

    test('non-implementer roles do not receive the section', async () => {
      const ctx = await buildRoleContext(PLAN_TASK_ID, 'planner', TASK);
      expect(ctx).not.toContain('変更対象ファイルの行数状況');
    });
  });
});

describe('context metrics + budget wiring (task 632)', () => {
  const ORIGINAL_BUDGET = process.env.RAPITAS_CONTEXT_BUDGET;
  const LONG_RESEARCH = 'R'.repeat(13000);

  beforeEach(() => {
    delete process.env.RAPITAS_CONTEXT_BUDGET;
    recordContextMetricsSpy.mockClear();
    sentinels.plan = null;
    sentinels.research = null;
  });

  afterAll(() => {
    if (ORIGINAL_BUDGET === undefined) delete process.env.RAPITAS_CONTEXT_BUDGET;
    else process.env.RAPITAS_CONTEXT_BUDGET = ORIGINAL_BUDGET;
    sentinels.plan = null;
    sentinels.research = null;
  });

  test.each(['researcher', 'planner', 'implementer', 'verifier', 'auto_verifier'])(
    '%s records section metrics exactly once per build',
    async (role) => {
      await buildRoleContext(1, role as Parameters<typeof buildRoleContext>[1], TASK);
      expect(recordContextMetricsSpy).toHaveBeenCalledTimes(1);
    },
  );

  test('default (log) mode injects a long research body unmodified (no truncation)', async () => {
    sentinels.plan = '# 実装計画\n\n(plan body)';
    sentinels.research = LONG_RESEARCH;
    const ctx = await buildRoleContext(PLAN_TASK_ID, 'implementer', TASK);
    expect(ctx).toContain(LONG_RESEARCH);
    expect(ctx).not.toContain('…[truncated:');
  });

  test('enforce mode clamps the with-plan research injection at 12000 chars', async () => {
    process.env.RAPITAS_CONTEXT_BUDGET = 'enforce';
    sentinels.plan = '# 実装計画\n\n(plan body)';
    sentinels.research = LONG_RESEARCH;
    const ctx = await buildRoleContext(PLAN_TASK_ID, 'implementer', TASK);
    expect(ctx).toContain(`${'R'.repeat(12000)}\n\n…[truncated: 1000 chars]`);
    expect(ctx).not.toContain('R'.repeat(12001));
    // The plan body (gate material downstream) is injected untouched.
    expect(ctx).toContain('# 実装計画');
  });

  test('enforce mode leaves research untouched when there is NO plan (lightweight)', async () => {
    process.env.RAPITAS_CONTEXT_BUDGET = 'enforce';
    sentinels.research = LONG_RESEARCH;
    const ctx = await buildRoleContext(PLAN_TASK_ID, 'implementer', TASK);
    expect(ctx).toContain(LONG_RESEARCH);
    expect(ctx).not.toContain('…[truncated:');
  });
});

describe('verifier context — previous round', () => {
  test('hands the previous verify.md open items to the next verifier', async () => {
    const ctx = await buildRoleContext(REVERIFY_TASK_ID, 'verifier', TASK);
    expect(ctx).toContain('前回の検証結果（引き継ぎ）');
    expect(ctx).toContain('失効リンクが 200 を返す');
  });

  test('says nothing about a previous round on the first verify', async () => {
    const ctx = await buildRoleContext(1, 'verifier', TASK);
    expect(ctx).not.toContain('前回の検証結果（引き継ぎ）');
  });
});
