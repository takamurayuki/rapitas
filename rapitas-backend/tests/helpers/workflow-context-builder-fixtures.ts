/**
 * workflow-context-builder-fixtures
 *
 * Module mocks, sentinels and the mocked builder import shared by the
 * workflow-context-builder test files.
 */
import { mock } from 'bun:test';

// Sentinel task id whose plan.md is served by the mock below — lets the
// with-plan implementer path (file-size awareness injection, task 600) be
// exercised end-to-end without seeding the shared DB with fixture rows.
export const PLAN_TASK_ID = 600600;
/** A task with a previous verify.md (task 521: the verifier judged each round from scratch). */
export const REVERIFY_TASK_ID = 521521;
/** Per-test plan.md / research.md bodies (an object so importers can reassign them). */
export const sentinels: { plan: string | null; research: string | null } = {
  plan: null,
  research: null,
};

/** Mirror of the real OpenSubtasksError (mock.module needs every export). */
class OpenSubtasksError extends Error {}

// readWorkflowFile is mocked so workflow-file reads are deterministic: null for
// every task (taskId 1 tests depend on "no plan.md") except the sentinel's
// plan. Full export mirror — bun's mock.module is process-global, so a partial
// mock would break any transitive importer with an export-not-found error.
mock.module('../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: mock((taskId: number, fileType: string) => {
    if (taskId === REVERIFY_TASK_ID && fileType === 'verify') {
      return Promise.resolve('| 2 共有リンク | ❌ 未達 | 失効リンクが 200 を返す |');
    }
    if (taskId !== PLAN_TASK_ID) return Promise.resolve(null);
    if (fileType === 'plan') return Promise.resolve(sentinels.plan);
    if (fileType === 'research') return Promise.resolve(sentinels.research);
    return Promise.resolve(null);
  }),
  writeWorkflowFile: mock((_t: number, _f: string, content: string) => Promise.resolve(content)),
  archiveWorkflowFile: mock(() => Promise.resolve(false)),
  resolveWorkflowDir: mock(() => Promise.resolve(null)),
  cleanupRootWorkflowFiles: mock(() => Promise.resolve()),
  looksLikeAgentLog: mock(() => false),
  sliceFromReportHeading: mock((text: string) => text),
  extractMarkdownFromOutput: mock((output: string) => output),
  OpenSubtasksError,
}));

// Spy on the metrics hook: keeps builder tests DB-free (no TimelineEvent
// writes) and lets the wiring tests assert one recording per role. Full export
// mirror as required by process-global mock.module.
export const recordContextMetricsSpy = mock((..._args: unknown[]) => Promise.resolve());
mock.module('../../services/workflow/workflow-context-metrics', () => ({
  recordContextMetrics: recordContextMetricsSpy,
  computeSectionMetrics: mock(() => ({ sections: [], totalChars: 0, totalEstTokens: 0 })),
  estimateTokens: mock(() => 0),
}));

// NOTE: All four role builders (researcher/planner/implementer/verifier) call
// buildMemoryContext, which reaches a real Postgres via searchKnowledgeHybrid
// (lexical + vector channels). In this hermetic suite that DB is unreachable,
// and the embedding warm-up + connection-retry path burns the full 5000ms
// bun:test default timeout per test (task 865: 38 fail). Mock it to keep
// every builder test DB-free. Full export mirror required by mock.module.
mock.module('../../services/workflow/workflow-memory-context', () => ({
  buildMemoryContext: mock(() => Promise.resolve('')),
  applyOutcomeWeighting: mock((entries: unknown[]) => entries),
  renderMemorySection: mock(() => ''),
  TEXT: { ja: {}, en: {} },
}));

// NOTE (task 865): beyond buildMemoryContext, the four builders transitively
// touch prisma directly through ~10 other helpers (hypothesis ledger,
// playbook, critic feedback, CBR case, rejected/revised-plan context,
// pitfalls, goal anchor, verifier diff/acceptance lookups) — each an
// independent import that would need its own full-export mock. Every one of
// those helpers already fails soft (catch → '' / null / []) on a DB error;
// the only problem is an unreachable localhost:5432 taking ~5s per call to
// reject, which alone exceeds bun's 5000ms default test timeout. A Proxy that
// resolves every prisma model.method call to a benign empty value keeps the
// whole chain DB-free without tracking every call site (and without
// suppressing a real behavioural assertion — none of these tests assert on
// hypothesis/playbook/CBR content).
function benignPrismaResult(method: string): unknown {
  if (method === 'findMany' || method === 'groupBy') return [];
  if (method === 'count') return 0;
  if (method === 'updateMany' || method === 'deleteMany') return { count: 0 };
  return null; // findFirst / findUnique / create / update / delete / upsert / aggregate
}
const mockPrisma = new Proxy(
  {},
  {
    get: (_target, _model: string) =>
      new Proxy(
        {},
        {
          get: (_t2, method: string) => mock(() => Promise.resolve(benignPrismaResult(method))),
        },
      ),
  },
);
// Full export mirror of config/database.ts (prisma + ensureDatabaseConnection):
// some transitive dependency of the four builders re-exports both through the
// config barrel (config/index.ts), so omitting ensureDatabaseConnection here
// breaks that barrel's own re-export statement at module-load time.
mock.module('../../config/database', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: mock(() => Promise.resolve()),
}));

export const { buildRoleContext, researchModeDirective, applyPlanModeDirective } =
  await import('../../services/workflow/workflow-context-builder');

export const TASK = { title: 'Test task', description: 'A test description' };
