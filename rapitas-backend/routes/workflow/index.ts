/**
 * AUTO-GENERATED — DO NOT EDIT.
 *
 * Run `bun run generate:route-barrels` to regenerate from
 * routes/route-barrel-legacy-manifest.json + *.routes.ts auto-discovery
 * (see scripts/generate-route-barrels.cjs).
 */
import { Elysia } from 'elysia';
import { workflowRoutes } from './core/workflow';
import { workflowRolesRoutes } from './core/workflow-roles';
import { orchestraRoutes } from './orchestra';
import { workflowLearningRoutes } from './workflow-learning';
import { themeAutoRunRoutes } from './theme-auto-run';
import { taskSpecRoutes } from '../tasks/task-spec-routes';
import { deviationRoutes } from './deviation';
import autoRunActivityRoute from './auto-run-activity.routes';
import budgetTaskBudgetOverrideRoute from './budget/task-budget-override.routes';
import ciRepairCloseRoute from './ci-repair-close.routes';
import corePhaseRoutingRoute from './core/phase-routing.routes';
import executionDashboardRoute from './execution-dashboard.routes';
import haltReleaseRoute from './halt-release.routes';
import phaseTimelineRoute from './phase-timeline.routes';
import planDeclarationFilesRoute from './plan-declaration-files.routes';
import queueSlotReleaseRoute from './queue-slot-release.routes';
import resumeConditionRoute from './resume-condition.routes';
import reviewHoldRoute from './review-hold.routes';
import screenDesignRuleRoute from './screen-design-rule.routes';
import screenResultDiffRoute from './screen-result-diff.routes';
import screenResultImageRoute from './screen-result-image.routes';
import screenUsageRoute from './screen-usage.routes';
import themeSlotReleaseRoute from './theme-slot-release.routes';

export { workflowRoutes } from './core/workflow';
export { workflowRolesRoutes } from './core/workflow-roles';
export { orchestraRoutes } from './orchestra';
export { workflowLearningRoutes } from './workflow-learning';
export { themeAutoRunRoutes } from './theme-auto-run';
export { taskSpecRoutes } from '../tasks/task-spec-routes';
export { deviationRoutes } from './deviation';

export const workflowDomainRoutes = new Elysia()
  .use(workflowRoutes)
  .use(workflowRolesRoutes)
  .use(orchestraRoutes)
  .use(workflowLearningRoutes)
  .use(themeAutoRunRoutes)
  .use(taskSpecRoutes)
  .use(deviationRoutes)
  .use(autoRunActivityRoute)
  .use(budgetTaskBudgetOverrideRoute)
  .use(ciRepairCloseRoute)
  .use(corePhaseRoutingRoute)
  .use(executionDashboardRoute)
  .use(haltReleaseRoute)
  .use(phaseTimelineRoute)
  .use(planDeclarationFilesRoute)
  .use(queueSlotReleaseRoute)
  .use(resumeConditionRoute)
  .use(reviewHoldRoute)
  .use(screenDesignRuleRoute)
  .use(screenResultDiffRoute)
  .use(screenResultImageRoute)
  .use(screenUsageRoute)
  .use(themeSlotReleaseRoute);
