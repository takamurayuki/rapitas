/**
 * Deploy routes
 *
 * Asking the running process to activate code that is already merged.
 *
 * Thin layer — the decision and the git steps live in
 * `services/scheduling/auto-restart-merged-code/deploy-now`. This exists
 * because the automatic path is governed by timing gates measured in tens of
 * minutes, and there was no way for a person (or an agent, which cannot pull
 * the primary checkout itself) to say "now".
 *
 * GET reports; POST acts. They are separate because the POST restarts the
 * process, so it is not something to press in order to find out.
 *
 * GET also lists which IDs are counted as active executions and where each one
 * is held, so a restart that keeps waiting can be traced from outside.
 *
 * POST /restart restarts without pulling (`restart-only.ts`). It is separate
 * from /now because /now refuses a dirty checkout or one with nothing new, and
 * neither is a reason to refuse a plain restart.
 */
import { Elysia } from 'elysia';
import {
  deployNow,
  inspectDeploy,
  type DeployNowResult,
  type DeployInspection,
} from '../../services/scheduling/auto-restart-merged-code/deploy-now';
import { getAutoRestartMergedCodeScheduler } from '../../services/scheduling/auto-restart-merged-code';
import {
  restartOnly,
  type RestartOnlyResult,
} from '../../services/scheduling/auto-restart-merged-code/restart-only';
import {
  getActiveExecutionDiagnostics,
  type ActiveExecutionSnapshot,
} from '../../services/agents/resumable-execution/current-active-task-ids';
import { createLogger } from '../../config/logger';

const log = createLogger('deploy-routes');

/**
 * Collaborators of the router.
 *
 * Injected rather than reached for, following `canary.routes.ts`: the tests
 * would otherwise have to `mock.module` the scheduler, and that replaces it
 * process-wide for every other test file in the run. Measured here — it took
 * `index.test.ts` from 45 passing to 58 failing, because its own
 * `AutoRestartMergedCodeScheduler` had been swapped for the stub.
 */
export interface DeployRouteDeps {
  startupCommit?: () => string | null;
  deploy?: (startupCommit: string | null) => Promise<DeployNowResult>;
  inspect?: (startupCommit: string | null) => Promise<DeployInspection>;
  diagnose?: () => Promise<ActiveExecutionSnapshot>;
  restart?: () => Promise<RestartOnlyResult>;
}

/**
 * Build the deploy router.
 *
 * @param deps - Stand-ins for the scheduler and the deploy service / 差し替え用の依存
 * @returns The router / ルーター
 */
export function createDeployRoutes(deps: DeployRouteDeps = {}) {
  const startupCommit =
    deps.startupCommit ?? (() => getAutoRestartMergedCodeScheduler().getStartupCommit());
  const runDeploy = deps.deploy ?? deployNow;
  const runInspect = deps.inspect ?? inspectDeploy;
  const runDiagnose = deps.diagnose ?? getActiveExecutionDiagnostics;
  const runRestart = deps.restart ?? restartOnly;

  // The diagnostics are auxiliary: their failure must not hide ready/reason, and
  // must not look like "zero counted". The error text stays in the log.
  const readDiagnostics = async () => {
    try {
      return { available: true as const, ...(await runDiagnose()) };
    } catch (err) {
      log.warn({ err }, '[deploy] Failed to collect active execution diagnostics');
      return { available: false as const };
    }
  };

  return new Elysia({ prefix: '/deploy' })
    .get('/status', async () => {
      const inspection = await runInspect(startupCommit());
      return { ...inspection, activeExecutionDiagnostics: await readDiagnostics() };
    })

    .post('/now', async ({ set }) => {
      const result = await runDeploy(startupCommit());
      // 409 for a refusal: the request was well-formed and the server is
      // simply not in a state to do it. A 200 with deployed:false would be
      // read as success by anything that only looks at the status.
      if (!result.deployed) set.status = 409;
      return result;
    })

    .post('/restart', async ({ set }) => {
      const result = await runRestart();
      // 409 for the same reason as /now. A repeat while the first request is
      // still going down is 200 'already-restarting': the restart is coming.
      if (!result.restarting) set.status = 409;
      return result;
    });
}

export const deployRoutes = createDeployRoutes();

export default deployRoutes;
