/**
 * Plan save paths vs. broad declarations (task 1679): the HTTP save and the CLI
 * harvest + epilogue. Imports only entry points that predate the check, and
 * names transition causes as strings, so this file fails on the old code.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AgentOrchestrator } from '../../../agents/agent-orchestrator';

const repo = mkdtempSync(join(tmpdir(), 'plan-breadth-'));
mkdirSync(join(repo, 'pkg', 'big'), { recursive: true });
for (let i = 0; i < 31; i++) writeFileSync(join(repo, 'pkg', 'big', `f${i}.ts`), '');
execFileSync('git', ['init', '-q'], { cwd: repo });
afterAll(() => rmSync(repo, { recursive: true, force: true }));

type Row = { cause: string; toStatus: string; metadata: string; createdAt: Date };
let task: Record<string, unknown> & { workflowStatus: string };
let rows: Row[] = [];
let plan: string | null = null;

type Where = {
  cause?: string | { in: string[] };
  createdAt?: { gte: Date };
  metadata?: { contains: string };
};
const match = (w: Where) =>
  rows.filter(
    (r) =>
      (typeof w.cause === 'string'
        ? r.cause === w.cause
        : !w.cause || w.cause.in.includes(r.cause)) &&
      (!w.createdAt || r.createdAt >= w.createdAt.gte) &&
      (!w.metadata || r.metadata.includes(w.metadata.contains)),
  );
const add = (d: { cause: string; toStatus?: string; metadata?: string }) =>
  rows.push({ toStatus: '', metadata: '{}', createdAt: new Date(), ...d });

const prisma = {
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prisma),
  task: {
    findUnique: async () => ({ ...task, workingDirectory: repo, theme: null }),
    update: async (a: { data: Record<string, unknown> }) => Object.assign(task, a.data),
    updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const ok = Object.entries(a.where).every(([k, v]) => k === 'id' || task[k] === v);
      if (ok) Object.assign(task, a.data);
      return { count: ok ? 1 : 0 };
    },
  },
  agentSession: { findFirst: async () => null },
  workflowTransition: {
    findFirst: async (a: { where: Where; skip?: number }) =>
      [...match(a.where)].reverse()[a.skip ?? 0] ?? null,
    count: async (a: { where: Where }) => match(a.where).length,
    create: async (a: { data: { cause: string; toStatus: string; metadata: string } }) =>
      add(a.data),
  },
  workflowFile: { findFirst: async () => (plan === null ? null : { content: plan }) },
};
mock.module('../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => undefined,
}));
const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
const logging = { createLogger: () => noop, logger: noop, getBackendLogFilePath: () => '' };
mock.module('../../../../config', () => ({ prisma, ...logging }));
mock.module('../../../../config/logger', () => logging);
mock.module('../../transition-recorder', () => ({
  recordTransition: async (t: { cause: string; metadata?: unknown }) =>
    add({ cause: t.cause, metadata: JSON.stringify(t.metadata ?? {}) }),
}));
const writeWorkflowFile = mock(async (_id: number, _type: string, content: string) => {
  plan = content;
  return content;
});
const archiveWorkflowFile = mock(async () => {
  plan = null;
  return true;
});
mock.module('../../workflow-file-utils', () => ({
  readWorkflowFile: async (_id: number, type: string) => (type === 'plan' ? plan : null),
  writeWorkflowFile,
  archiveWorkflowFile,
  extractMarkdownFromOutput: (text: string) => text,
  sliceFromReportHeading: (text: string) => text,
  looksLikeAgentLog: () => false,
}));
mock.module('../../workflow-invariants', () => ({ checkWorkflowInvariants: async () => [] }));
mock.module('../../workflow-redispatch', () => ({ scheduleWorkflowRedispatch: () => {} }));
const maybeAutoApprovePlan = mock(async () => ({ autoApproved: false }));
mock.module('../../plan-auto-approve', () => ({ maybeAutoApprovePlan }));
const settleFirstPlanFit = mock(async () => ({ rolledBack: false, asked: false }));
mock.module('../../task-fit/task-fit-plan-split', () => ({ settleFirstPlanFit }));
mock.module('../../phase-critic', () => ({
  applyPhaseCriticGate: async () => ({ bounced: false }),
}));
mock.module('../../phase-critic/critic-rejection-guard', () => ({
  criticRejectedSince: async () => false,
}));

// The HTTP handler's other stages are doubles; the critic gate stage is real.
const realCriticGate = await import('../../../../routes/workflow/handlers/file-save/critic-gate');
mock.module('../../../../routes/workflow/core/workflow-helpers', () => ({
  VALID_FILE_TYPES: ['research', 'question', 'plan', 'verify'],
  resolveWorkflowDir: async () => null,
  getFileInfo: async () => ({ exists: false }),
}));
mock.module('../../../../routes/workflow/handlers/file-save', () => ({
  validateFileType: (ft: string) => ft,
  resolveTargetTask: async () => ({
    task: { workflowStatus: 'research_done', workflowMode: 'standard' },
    categoryId: 1,
    themeId: 1,
  }),
  guardStatusTransition: async () => ({ ok: true, status: 'research_done' }),
  guardParentSubtasksTerminal: async () => {},
  prepareAndPersistContent: async ({ body }: { body: { content: string } }) => {
    plan = body.content;
    return { ok: true, content: body.content, fileLanguage: 'ja', savedContent: body.content };
  },
  computeAndApplyStatusTransition: async () => {
    task.workflowStatus = 'plan_created';
    return { newStatus: 'plan_created' };
  },
  runPhaseCriticGate: realCriticGate.runPhaseCriticGate,
  runPlanPostProcessing: async ({ newStatus }: { newStatus: string }) => ({
    newStatus,
    autoApproved: false,
    splitResult: null,
  }),
  runVerifyPostSaveAutomation: async ({ newStatus }: { newStatus: string }) => ({
    newStatus,
    taskMarkedDone: false,
    autoCommitPRResult: {},
  }),
}));

const { handleSaveFile } =
  await import('../../../../routes/workflow/handlers/workflow-handlers-files');
const { runPhaseEpilogue, harvestInvestigationOutput } =
  await import('../../workflow-cli-executor-epilogue');

const planWith = (files: string[]) =>
  '# 実装計画\n\n```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: [], externalHosts: [] }) +
  '\n```\n';
const BROAD = planWith(['pkg/big/**']);
const NARROW = planWith(['pkg/big/f1.ts', 'pkg/big/new-dir/*']);

const save = async (content: string) =>
  (await handleSaveFile({
    params: { taskId: '1679', fileType: 'plan' },
    body: { content },
    set: { status: 200 },
  })) as { criticReasons?: string[] };

const transition = {
  role: 'planner' as const,
  outputFile: 'plan' as const,
  nextStatus: 'plan_created' as const,
};
type Result = Awaited<ReturnType<AgentOrchestrator['executeTask']>>;
const cliRun = async (content: string, phaseStartedAt = new Date(Date.now() - 1000)) => {
  const result = { success: true, output: '', finalMessage: content } as Result;
  await harvestInvestigationOutput({
    taskId: 1679,
    transition,
    result,
    isInvestigationPhase: true,
    phaseStartedAt,
  });
  return runPhaseEpilogue({
    taskId: 1679,
    transition,
    session: { id: 1 },
    result,
    resolvedWorktreePath: null,
    language: 'ja',
    phaseStartedAt,
  });
};

beforeEach(() => {
  task = { id: 1679, workflowStatus: 'research_done', workflowMode: 'standard', status: 'x' };
  rows = [];
  plan = null;
  writeWorkflowFile.mockClear();
  archiveWorkflowFile.mockClear();
  maybeAutoApprovePlan.mockClear();
  settleFirstPlanFit.mockClear();
});

describe('HTTP save', () => {
  test('a declaration covering 31 files is sent back with the count', async () => {
    const response = await save(BROAD);
    expect(task.workflowStatus).toBe('research_done');
    expect(response.criticReasons?.join('\n')).toContain('pkg/big/**');
    expect(response.criticReasons?.join('\n')).toContain('31');
    expect(archiveWorkflowFile).toHaveBeenCalledTimes(1);
  });

  test('listed files and a not-yet-existing folder are saved as is', async () => {
    await save(NARROW);
    expect(task.workflowStatus).toBe('plan_created');
    expect(plan).toBe(NARROW);
  });

  test('the harvest after an HTTP bounce does not bring the plan back', async () => {
    const phaseStartedAt = new Date(Date.now() - 1000);
    await save(BROAD);
    const out = await cliRun(BROAD, phaseStartedAt);
    expect(writeWorkflowFile).not.toHaveBeenCalled();
    expect(out).toMatchObject({ superseded: true, phaseStatus: 'research_done' });
  });
});

describe('CLI harvest + epilogue', () => {
  test('a broad declaration is sent back before split check and approval', async () => {
    const out = await cliRun(BROAD);
    expect(out.phaseStatus).toBe('research_done');
    expect(task.workflowStatus).toBe('research_done');
    expect(rows.find((r) => r.cause === 'plan_breadth_failed')?.metadata).toContain('31');
    expect(settleFirstPlanFit).not.toHaveBeenCalled();
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
  });

  test('a narrow declaration goes on to approval', async () => {
    const out = await cliRun(NARROW);
    expect(out.phaseStatus).toBe('plan_created');
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
  });

  test('a harvest that overwrote an HTTP-saved plan is also checked', async () => {
    task.workflowStatus = 'plan_created';
    const out = await cliRun(BROAD);
    expect(out.phaseStatus).toBe('research_done');
    expect(task.workflowStatus).toBe('research_done');
  });
});
