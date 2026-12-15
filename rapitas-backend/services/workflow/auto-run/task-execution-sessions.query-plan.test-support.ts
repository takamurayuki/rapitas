/**
 * task-execution-sessions.query-plan.test-support
 *
 * Test-only: the query shape of every AgentExecution read that is narrowed by
 * task (70 sites, task 1843), before and after the session-id rewrite, and the
 * rule that decides from SQLite's plan whether a site had to change.
 * Not a test itself. Line numbers are those of the code before the rewrite.
 */
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';

type Where = Record<string, unknown>;

/** How one site narrows to its task(s). */
export type Scope = (mode?: string | { in: string[] }) => Where;

/** One read of AgentExecution narrowed by task. */
export interface Site {
  site: string;
  /** Prisma args for the given task scope. */
  args: (scope: Scope) => Where;
  op?: 'count';
  /** True when the plan showed a read that grows with the table. */
  fix: boolean;
  /** Shape after the rewrite when a predicate or `take` moved into code. */
  after?: Site['args'];
}

/** The relation filter the sites used before the rewrite. */
export const relationScope =
  (multi: boolean): Scope =>
  (mode) => ({
    session: {
      ...(mode ? { mode } : {}),
      config: { taskId: multi ? { in: [1, 2] } : 1 },
    },
  });

/** The filter taskExecutionFilter returns (the mode is applied to the session read). */
export const sessionScope: Scope = () => ({ sessionId: { in: [11, 12] } });

const ACTIVE = ['running', 'pending', 'waiting_for_input'];
const since = new Date('2026-12-01T00:00:00Z');
const R = NOT_REVIEW_COST_ROW;
const IMPL = 'workflow-implementer';
const newest = { createdAt: 'desc' };
const newestById = [{ createdAt: 'desc' }, { id: 'desc' }];
const byId = { id: 'desc' };

const review = (orderBy: unknown): Site['args'] => {
  return (s) => ({ where: { ...R, ...s() }, orderBy, take: 1 });
};
const inFlight = (extra: Where = {}, statuses: string[] = ACTIVE): Site['args'] => {
  return (s) => ({ where: { ...extra, status: { in: statuses }, ...s() }, take: 1 });
};
const unfiltered: Site['args'] = (s) => ({ where: s() });
const freshRunning: Site['args'] = (s) => ({
  where: { status: 'running', heartbeatAt: { gte: since }, ...s() },
});
const successor: Site['args'] = (s) => ({
  where: { ...R, id: { gt: 10 }, status: { in: [...ACTIVE, 'completed'] }, ...s() },
  take: 1,
});
const successorAfter: Site['args'] = (s) => ({ where: { ...R, id: { gt: 10 }, ...s() } });
const justCompleted: Site['args'] = (s) => ({
  where: { ...s(), completedAt: { gte: since } },
  take: 1,
});

const site = (
  name: string,
  args: Site['args'],
  fix: boolean,
  op?: 'count',
  after?: Site['args'],
): Site => ({ site: name, args, fix, op, after });

const W = 'services/workflow';
const A = `${W}/auto-run`;

/** Sites narrowed to several tasks (the relation form uses `taskId: { in }`). */
export const MULTI_TASK = new Set([
  'routes/agents/execution-management/agent-resume-router.ts:288',
  'services/task/next-up-wait-reason.ts:253',
  `${W}/code-change-record/bounce-attribution.ts:135`,
  'services/self-learning/prompt-evolution-runner.ts:156',
  'routes/agents/agent-metrics/queries/role-model-outcomes/role-model-outcomes-query.ts:94',
  `${A}/auto-run-global-active-count.ts:44`,
  `${A}/parallel/global-active-slots.ts:39`,
  `${A}/parallel/slot/enrolled-parallel.ts:45`,
  'routes/agents/execution/routes/status-route.ts:114',
  'services/scheduling/auto-restart-merged-code/restart-snapshot.ts:93',
  'services/agents/stop-task-agents.ts:139',
]);

/**
 * Already index-driven before (the mode predicate made SQLite drive from the
 * config), yet rewritten so no task-narrowed read keeps a `session` filter
 * (approved decision D2 of task 1843).
 */
export const REWRITTEN_FOR_MODE = new Set([
  `${W}/verifier-eligibility.ts:109`,
  `${W}/implementer-escalation.ts:183`,
  'services/ai/model-tier-table/executor-model.ts:54',
  `${W}/code-change-record/bounce-attribution.ts:135`,
  'services/self-learning/prompt-evolution-runner.ts:156',
]);

/** Class S: no usable index for the AgentExecution predicate or order. */
const SCANNING: Site[] = [
  site(
    'services/agent-execution/task-active-time.ts:141',
    (s) => ({ where: s(), orderBy: { startedAt: 'asc' } }),
    true,
  ),
  site(
    `${A}/auto-run-liveness.ts:103`,
    (s) => ({
      where: { ...s(), heartbeatAt: { not: null } },
      orderBy: { heartbeatAt: 'desc' },
      take: 1,
    }),
    true,
  ),
  site(
    `${W}/workflow-reconciler-zero-progress.ts:105`,
    (s) => ({
      where: {
        ...s(),
        OR: [
          { createdAt: { gte: since } },
          { heartbeatAt: { gte: since } },
          { completedAt: { gte: since } },
        ],
      },
    }),
    true,
    'count',
  ),
  site(`${W}/zero-progress/zero-progress-lookups.ts:26`, review(newest), true),
  site(`${W}/publication-cancellation-guard.ts:42`, review(newestById), true),
  site('services/supervision/ask-rapi/ask-rapi-state.ts:122', review(newestById), true),
  site('services/assistant/status/status-inquiry.ts:187', review(newestById), true),
  site(`${W}/verify-self-repair.ts:162`, review(newestById), true),
  site(`${W}/verify-repair-commit.ts:69`, review(newestById), true),
  site(`${W}/verify-repair-queue.ts:91`, review(newestById), true),
  site(`${W}/self-check/self-check-apply.ts:111`, review(newestById), true),
  site(`${W}/requirement-replan-decision.ts:113`, review(byId), true),
  site(`${W}/requirement-replan-service.ts:57`, review(byId), true),
  site(`${W}/reviewed-empty-diff.ts:30`, review(byId), true),
  site('services/agents/settle-stopped-tasks.ts:28', review(byId), true),
  site(`${W}/verifier-ground-truth.ts:19`, review(newest), true),
  site(
    `${W}/verifier-eligibility.ts:109`,
    (s) => ({
      where: { ...R, ...s({ in: ['workflow-verifier', 'workflow-reviewer'] }) },
      orderBy: newest,
      take: 1,
    }),
    false,
  ),
  site(`${W}/outcome-telemetry.ts:45`, review(newest), true),
  site(`${W}/wall-clock-repeat-halt.ts:100`, review(newest), true),
  site(`${W}/supervisor-incident-evidence.ts:149`, review(newest), true),
  site(
    `${W}/implementation-summary/implementer-run.ts:55`,
    (s) => ({ where: { ...R, ...s() }, orderBy: { createdAt: 'asc' } }),
    true,
  ),
  site(
    `${W}/implementer-escalation.ts:183`,
    (s) => ({ where: { ...R, ...s(IMPL) }, orderBy: newest }),
    false,
  ),
  site(
    'services/ai/model-tier-table/executor-model.ts:54',
    (s) => ({ where: { ...R, ...s(IMPL) }, orderBy: newest }),
    false,
  ),
  site(
    `${W}/code-change-record/bounce-attribution.ts:135`,
    (s) => ({ where: { ...R, createdAt: { lt: since }, ...s(IMPL) } }),
    false,
  ),
  site(
    'services/self-learning/prompt-evolution-runner.ts:156',
    (s) => ({ where: { createdAt: { gte: since }, ...s(IMPL) } }),
    false,
  ),
  site('services/agent-execution/execution-queries.ts:53', review({ startedAt: 'desc' }), true),
  site('services/agent-execution/execution-queries.ts:101', review({ startedAt: 'desc' }), true),
  site('services/agent-execution/execution-continue.ts:47', review({ startedAt: 'desc' }), true),
  site(
    'routes/workflow/deviation/deviation-deps.ts:84',
    (s) => ({ where: s(), orderBy: newest, take: 20 }),
    true,
  ),
];

/** Class C: an index is used, but the rows it reads grow with the table. */
const PROPORTIONAL: Site[] = [
  site(
    'routes/agents/execution-management/agent-resume-router.ts:288',
    (s) => ({ where: { ...s(), startedAt: { not: null }, completedAt: { not: null } } }),
    true,
  ),
  site(
    'services/task/next-up-wait-reason.ts:253',
    (s) => ({
      where: { completedAt: { not: null }, ...s() },
      orderBy: { completedAt: 'desc' },
      take: 50,
    }),
    true,
  ),
  site(
    `${W}/phase-session-resume.ts:160`,
    (s) => ({
      where: { status: 'completed', claudeSessionId: { not: null }, ...s(IMPL) },
      orderBy: byId,
      take: 5,
    }),
    true,
    undefined,
    (s) => ({ where: { claudeSessionId: { not: null }, ...s() }, orderBy: byId }),
  ),
  site(
    `${W}/role-provider-resolver.ts:85`,
    (s) => ({
      where: { ...R, ...s(), status: 'completed', modelName: { not: null } },
      orderBy: { completedAt: 'desc' },
      take: 1,
    }),
    true,
    undefined,
    (s) => ({
      where: { ...R, ...s(), modelName: { not: null } },
      orderBy: { completedAt: 'desc' },
    }),
  ),
  site(
    'routes/workflow/handlers/file-save/verify-commit-pr-side-effects.ts:28',
    (s) => ({
      where: { ...R, ...s(), status: 'completed' },
      orderBy: { completedAt: 'desc' },
      take: 1,
    }),
    true,
    undefined,
    (s) => ({ where: { ...R, ...s() }, orderBy: { completedAt: 'desc' } }),
  ),
];

/** Class U: undecidable by reading the code. */
const UNDECIDED: Site[] = [
  site(`${W}/task-budget.ts:133`, unfiltered, true),
  site(`${W}/learning/task-work-time.ts:31`, unfiltered, true),
  site('services/task/task-measurement-snapshot.ts:84', unfiltered, true),
  site(`${W}/self-incident-evidence.ts:150`, (s) => ({ where: s(), take: 1 }), true),
  site(
    'routes/agents/agent-metrics/queries/role-model-outcomes/role-model-outcomes-query.ts:94',
    (s) => ({ where: s(), orderBy: { startedAt: 'asc' } }),
    true,
  ),
  site(
    'services/agents/orchestrator/auto-resume.ts:231',
    successor,
    true,
    undefined,
    successorAfter,
  ),
  site(
    'services/agents/orchestrator/stale-execution-recovery.ts:142',
    successor,
    true,
    undefined,
    successorAfter,
  ),
];

/** Class B: expected to read a bounded range through an index. */
const BOUNDED: Site[] = [
  site(
    `${A}/auto-run-liveness.ts:129`,
    (s) => ({ where: { ...s(), status: 'running', heartbeatAt: { gte: since } }, take: 1 }),
    false,
  ),
  site(`${A}/auto-run-global-active-count.ts:44`, freshRunning, false),
  site(`${A}/parallel/global-active-slots.ts:39`, freshRunning, false),
  site(
    `${A}/parallel/slot/enrolled-parallel.ts:45`,
    (s) => ({
      where: {
        status: { in: ['pending', 'running'] },
        ...s(IMPL),
        OR: [{ heartbeatAt: { gte: since } }, { heartbeatAt: null, createdAt: { gte: since } }],
      },
    }),
    false,
  ),
  // The negated task condition cannot be expressed as a session-id list.
  site(
    `${A}/queue-wait-exemption.ts:77`,
    () => ({
      where: {
        status: 'running',
        heartbeatAt: { gte: since },
        session: { config: { taskId: { not: 1 } } },
      },
      take: 1,
    }),
    false,
  ),
  site(`${A}/restart-wait-exemption.ts:34`, inFlight({}, ['running', 'pending']), false),
  site(`${A}/approval-pause-release.ts:117`, inFlight(), false),
  site(`${A}/auto-run-release-awaiting-approval.ts:118`, inFlight(), false),
  site(`${A}/awaiting-ci-orphan-item.ts:57`, (s) => ({ ...freshRunning(s), take: 1 }), false),
  site(
    'routes/agents/execution/routes/status-route.ts:114',
    (s) => ({
      where: { status: { in: ['running', 'waiting_for_input'] }, ...s() },
      orderBy: newest,
      take: 1,
    }),
    false,
  ),
  site(
    'services/scheduling/auto-restart-merged-code/restart-snapshot.ts:93',
    (s) => ({ where: { status: 'running', ...s() } }),
    false,
  ),
  site(
    'services/agents/stop-task-agents.ts:139',
    (s) => ({ where: { ...s(), status: { in: ACTIVE } }, orderBy: newest }),
    false,
  ),
  site('routes/workflow/handlers/file-save/late-fail/admission.ts:101', inFlight(R), false),
  site(
    `${W}/ci-repair-round/settle.ts:77`,
    inFlight({}, [...ACTIVE, 'interrupted']),
    false,
    'count',
  ),
  site(`${W}/blocked-retry-handoff.ts:92`, inFlight(), false),
  site(`${W}/invariant-repair.ts:101`, inFlight(), false),
  site(`${W}/manual-status/manual-status-queue-sync.ts:57`, inFlight(), false),
  site(`${W}/plan-approval-queue-sync.ts:90`, inFlight(), false),
  site(`${W}/queue-slot-release.ts:95`, inFlight(), false),
  site(`${W}/self-incident-evidence.ts:141`, inFlight(), false),
  site(
    `${W}/verify-repair-recovery.ts:90`,
    inFlight({}, [...ACTIVE, 'canceling', 'cancelling']),
    false,
  ),
  site(`${W}/workflow-reconciler.ts:111`, inFlight(), false),
  site(`${W}/workflow-reconciler-blocked-candidates.ts:21`, inFlight(), false),
  site(`${W}/workflow-reconciler-orphan-flag.ts:46`, inFlight(), false),
  site(`${W}/workflow-reconciler-undispatchable.ts:31`, inFlight(), false),
  site(
    `${W}/workflow-reconciler-zombie.ts:89`,
    (s) => ({
      where: { ...R, status: { in: ACTIVE }, AND: [{ sessionId: { not: 99 } }, s()] },
    }),
    false,
  ),
  site(`${W}/reconciler/sweep-candidates.ts:81`, justCompleted, true),
  site(`${W}/verify-settle-live-verifier.ts:74`, justCompleted, true),
  site(
    `${W}/resume-prompt/resume-prompt-select.ts:89`,
    (s) => ({
      where: { claudeSessionId: 'x', status: 'completed', ...s(IMPL) },
      orderBy: byId,
      take: 1,
    }),
    false,
  ),
];

export const SITES: Site[] = [...SCANNING, ...PROPORTIONAL, ...UNDECIDED, ...BOUNDED];

/**
 * Whether a plan reads a number of AgentExecution rows that grows with the table.
 *
 * @param plan - EXPLAIN QUERY PLAN details / 実行計画
 * @param where - The where clause that produced it / その where
 * @returns True when the site must be rewritten / 直す対象なら true
 */
export function growsWithTable(plan: string, where: Where): boolean {
  if (/SCAN (main\.)?AgentExecution\b/.test(plan)) return true;
  const status = JSON.stringify(where.status ?? '');
  if (/AgentExecution_status_heartbeatAt_idx/.test(plan) && status.includes('completed'))
    return true;
  const completedAt = where.completedAt as { not?: null; gte?: Date } | undefined;
  return (
    /AgentExecution_completedAt_idx/.test(plan) && !!completedAt && completedAt.gte === undefined
  );
}

/** True when a rewritten read is driven by the sessionId index or the primary key. */
export function readsBySession(plan: string): boolean {
  return (
    /SEARCH (main\.)?AgentExecution USING (COVERING )?INDEX AgentExecution_sessionId_idx/.test(
      plan,
    ) || /SEARCH (main\.)?AgentExecution USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(plan)
  );
}
