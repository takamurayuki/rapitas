/**
 * entry-point-check.fixtures
 *
 * Shared test data for task 1902: an in-memory stand-in for the tables the check
 * touches (with a serialising, rolling-back $transaction) and the real shape of
 * task 1898's plan rows and tests. No module mocks of its own.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const PLAN_1898 = `## 本番の入口

| 部品 | 本番の入口 | 確かめるテストの名前 |
| --- | --- | --- |
| \`VERIFY_CLAIM_GUIDANCE_JA\` と \`VERIFY_CLAIM_GUIDANCE_EN\` | \`services/workflow/workflow-context-builder.ts\` の \`buildRoleContext\`(verifier) | \`検証担当の文脈に置換で埋めない指示が記号のまま入る\` |
| \`VERIFY_CLAIM_GUIDANCE_JA\` | \`routes/agents/execution/shared/instruction-builder.ts\` の \`buildFullInstruction\` が呼ぶ \`buildWorkflowDisabledSection\` | \`ワークフロー無効モードの指示にも置換で埋めない指示が入る\` |
`;

export const TEST_PATH = 'services/workflow/workflow-role-prompts.verify-claim.test.ts';

const ROLE_CONTEXT_LINES = `const { buildRoleContext } = await import('./workflow-context-builder');
await buildRoleContext(1898, 'verifier', task, language);
`;

/** Before the bounce (commit 3e729de82): the part is called directly. */
export const PART_ONLY_TEST = `${ROLE_CONTEXT_LINES}const { buildWorkflowDisabledSection } =
  await import('../../routes/agents/execution/shared/instruction-workflow-disabled');
buildWorkflowDisabledSection(1898);
`;

/** After the repair: through the entry. */
export const ENTRY_TEST = `${ROLE_CONTEXT_LINES}const { buildFullInstruction } =
  await import('../../routes/agents/execution/shared/instruction-builder');
buildFullInstruction({ taskId: 1898, workflowDisabled: true });
`;

/** A temporary worktree holding one test file. */
export function makeWorktree(content: string): string {
  const root = mkdtempSync(join(tmpdir(), 'entry-point-check-'));
  mkdirSync(dirname(join(root, TEST_PATH)), { recursive: true });
  writeFileSync(join(root, TEST_PATH), content);
  return root;
}

export interface FakeTransition {
  taskId: number;
  cause: string;
  toStatus: string;
  fromStatus?: string;
  metadata?: string;
}

/** Task status, transition rows and timeline events, behind prisma-shaped calls. */
export function createFakeDb() {
  const state = {
    status: 'in_progress',
    plan: PLAN_1898 as string | null,
    worktree: null as string | null,
    transitions: [] as FakeTransition[],
    events: [] as Array<{ eventType: string; payload: string }>,
    failCreate: false,
  };
  const tables = {
    workflowFile: {
      findUnique: async () => (state.plan === null ? null : { content: state.plan }),
      findFirst: async () => (state.plan === null ? null : { id: 1 }),
    },
    task: {
      findUnique: async () => ({ workflowStatus: state.status, theme: { defaultBranch: 'dev' } }),
      updateMany: async (args: {
        where: { workflowStatus: string };
        data: { workflowStatus: string };
      }) => {
        if (state.status !== args.where.workflowStatus) return { count: 0 };
        state.status = args.data.workflowStatus;
        return { count: 1 };
      },
    },
    workflowTransition: {
      // Newest first, as every caller asks.
      findMany: async (args: { where: { cause?: string } }) =>
        state.transitions
          .filter((t) => !args.where.cause || t.cause === args.where.cause)
          .reverse(),
      create: async ({ data }: { data: FakeTransition }) => {
        if (state.failCreate) throw new Error('database is locked');
        state.transitions.push(data);
        return data;
      },
    },
    agentSession: {
      findFirst: async () => (state.worktree ? { worktreePath: state.worktree } : null),
    },
    agentExecutionConfig: { findUnique: async () => null },
    timelineEvent: {
      create: async ({ data }: { data: { eventType: string; payload: string } }) => {
        state.events.push(data);
        return { id: state.events.length };
      },
    },
  };
  let queue: Promise<unknown> = Promise.resolve();
  const $transaction = <T>(run: (tx: typeof tables) => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      const status = state.status;
      const rows = state.transitions.length;
      try {
        return await run(tables);
      } catch (err) {
        state.status = status;
        state.transitions.length = rows;
        throw err;
      }
    });
    queue = next.catch(() => {});
    return next;
  };
  return { state, prisma: { ...tables, $transaction } };
}
