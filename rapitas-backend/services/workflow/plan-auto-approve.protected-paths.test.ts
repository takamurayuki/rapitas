/**
 * plan-auto-approve.protected-paths.test
 *
 * A plan that changes a protected path or the Prisma schema must wait for a human
 * even with the global auto-approve setting (task 1601). The hold modules are
 * real; only the database, notifications and the transition recorder are doubles.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
// NOTE: The operator-decision gate (task 1584) runs after the holds tested here;
// it is answered 'pass' so this file keeps judging only its own hold.
// The growth gate (task 1622) has its own tests in plan-growth/.
mock.module('./plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => ({ verdict: 'pass', content: null }),
}));
mock.module('./plan-decision', () => ({
  buildOperatorDecisionSection: () => '',
  collectOperatorDecisions: async () => [],
  evaluatePlanDecisions: async () => ({ status: 'pass' }),
  PLAN_DECISION_CHECKED_CAUSE: 'plan_decision_checked',
  PLAN_DECISION_OVERRIDE_CAUSE: 'plan_decision_override',
  applyPlanDecisionAnswer: async () => null,
  raiseDecisionQuestion: async () => false,
  PLAN_DECISION_QUESTION_CAUSE: 'plan_decision_conflict_question',
}));
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

let planContent: string | null = null;
let planUnreadable = false;
let latestCause: string | null = null;
const approvals: Array<Record<string, unknown>> = [];

mock.module('../../config/database', () => ({
  prisma: {
    workflowFile: {
      findFirst: async () => {
        if (planUnreadable) throw new Error('plan unreadable');
        return planContent === null ? null : { content: planContent };
      },
    },
    workflowTransition: {
      findFirst: async (args: { where: { cause?: unknown } }) => {
        // isManualPlanApprovalHeld filters by cause; the "previous cause" lookup does not.
        if (args.where.cause !== undefined) return null;
        return latestCause === null ? null : { cause: latestCause };
      },
    },
    userSettings: { findFirst: async () => ({ autoApprovePlan: true }) },
    task: {
      findUnique: async () => ({
        autoApprovePlan: false,
        parentId: null,
        workflowStatus: 'plan_created',
        status: 'in-progress',
        updatedAt: new Date(0),
        themeId: 7,
        forbiddenChangeOverride: false,
        title: 'task',
      }),
      updateMany: async (args: Record<string, unknown>) => {
        approvals.push(args);
        return { count: 1 };
      },
    },
    activityLog: { create: async () => ({}) },
  },
}));

const recorded: Array<{ cause: string; metadata: Record<string, unknown> }> = [];
mock.module('./transition-recorder', () => ({
  recordTransition: async (input: { cause: string; metadata: Record<string, unknown> }) => {
    recorded.push(input);
  },
}));

const notifications: Array<{ title: string; message: string; themeId: number | null }> = [];
mock.module('./auto-run/auto-run-notifications-shared', () => ({
  notifyOnce: async (params: { title: string; message: string; themeId: number | null }) => {
    notifications.push(params);
  },
  taskLabel: async () => 'task',
}));
mock.module('./plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
mock.module('../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));

const { maybeAutoApprovePlan, resolveEffectiveAutoApprovePlan } =
  await import('./plan-auto-approve');

const plan = (...rows: string[]) => ['## 変更予定ファイル', '', ...rows, ''].join('\n');
const PROTECTED = 'rapitas-backend/services/workflow/phase-critic/phase-critic.ts';
/** A plan whose declaration lists `files` and whose changed-files section holds `rows`. */
const declared = (files: string[], ...rows: string[]) =>
  [plan(...rows), '```json:plan-declaration', JSON.stringify({ version: 1, files }), '```'].join(
    '\n',
  );
const run = () => maybeAutoApprovePlan(1601, 'ja', { autoAdvance: false });

beforeEach(() => {
  planContent = null;
  planUnreadable = false;
  latestCause = null;
  approvals.length = 0;
  recorded.length = 0;
  notifications.length = 0;
});

describe('maybeAutoApprovePlan: protected paths (task 1601)', () => {
  test('全体 glob 宣言は全体設定が有効でも人の承認を待つ', async () => {
    planContent = declared(['**']);
    expect(await run()).toEqual({ newStatus: 'plan_created', autoApproved: false });
    expect(approvals).toHaveLength(0);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].cause).toBe('plan_forbidden_change_hold');
    expect(recorded[0].metadata.paths).toEqual(['**']);
    expect(recorded[0].metadata.protectedPaths).toEqual(['**']);
    expect(notifications).toHaveLength(1);
    expect(await resolveEffectiveAutoApprovePlan(1601)).toBe(false);
  });

  test('holds a plan that changes a protected path despite the global setting', async () => {
    planContent = plan('| ファイル | 変更内容 |', '| --- | --- |', `| ${PROTECTED} | 変更 |`);
    expect(await run()).toEqual({ newStatus: 'plan_created', autoApproved: false });
    expect(approvals).toHaveLength(0);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].cause).toBe('plan_forbidden_change_hold');
    expect(recorded[0].metadata.protectedPaths).toEqual([PROTECTED]);
    expect(recorded[0].metadata.paths).toEqual([PROTECTED]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].themeId).toBe(7);
    expect(notifications[0].title).toBe('計画の承認待ち（保護パスの変更）');
    expect(notifications[0].message).toContain(PROTECTED);
    expect(notifications[0].message).not.toContain('overrideForbiddenChange');
  });

  test('holds a schema plan and records the schema path', async () => {
    planContent = plan('- `rapitas-backend/prisma/schema/task.prisma`');
    expect((await run()).autoApproved).toBe(false);
    expect(recorded[0].metadata.paths).toEqual(['rapitas-backend/prisma/schema/task.prisma']);
    expect(notifications[0].message).toContain('overrideForbiddenChange');
  });

  test('does not notify again when the newest cause is already the hold', async () => {
    latestCause = 'plan_forbidden_change_hold';
    planContent = plan('- `.husky/pre-commit`');
    await run();
    expect(recorded).toHaveLength(1);
    expect(notifications).toHaveLength(0);
  });

  test('approves a plan that only lists protected paths as untouched', async () => {
    planContent = plan(
      '- `rapitas-backend/services/foo.ts`',
      '- .husky/ と .github/workflows/ は触れない',
      '- 非対象: services/agents/verification/',
      '',
      '### 変更しないファイル',
      '',
      `- ${PROTECTED}`,
    );
    expect((await run()).autoApproved).toBe(true);
    expect(approvals).toHaveLength(1);
  });

  test('approves untouched notes written politely or with a supplement', async () => {
    planContent = plan(
      '- `rapitas-backend/services/foo.ts`',
      '- `.husky/` は今回は変更しません（参照のみ）',
      `- \`${PROTECTED}\`（保護パス）には触れません。`,
    );
    expect((await run()).autoApproved).toBe(true);
  });

  test.each([
    '| `rapitas-backend/prisma/schema/workflow.prisma` | スキーマ変更は不要 |',
    '`.husky/pre-commit` は変更しません。理由は不要だからです。',
    '`services/agents/verification/` は触りません。そのまま使います。',
    '`.husky/` の変更が必要なので、避けて記録済みの値を出す。',
  ])('with a safe declaration, approves prose that only names a path: %s', async (row) => {
    planContent = declared(['src/foo.ts'], row);
    expect((await run()).autoApproved).toBe(true);
    expect(recorded.map((r) => r.cause)).toEqual(['auto_approve_plan']);
  });

  test('holds a schema file listed only in the declaration, with the override steps', async () => {
    planContent = declared(['rapitas-backend/prisma/schema/workflow.prisma'], '- `src/foo.ts`');
    expect((await run()).autoApproved).toBe(false);
    expect(approvals).toHaveLength(0);
    expect(recorded[0].metadata.instruction).toContain('overrideForbiddenChange');
  });

  test('an unreadable plan is held, a missing plan row is not', async () => {
    planUnreadable = true;
    expect((await run()).autoApproved).toBe(false);
    expect(recorded[0].metadata.unreadable).toBe(true);
    expect(notifications[0].message).toContain('読み取れない');

    planUnreadable = false;
    expect((await run()).autoApproved).toBe(true);
  });
});

describe('resolveEffectiveAutoApprovePlan: protected paths (task 1601)', () => {
  test('is false for a protected-path plan and true without a plan yet', async () => {
    planContent = plan('- `scripts/pre-commit-check.cjs`');
    expect(await resolveEffectiveAutoApprovePlan(1601)).toBe(false);
    planContent = null;
    expect(await resolveEffectiveAutoApprovePlan(1601)).toBe(true);
  });
});
