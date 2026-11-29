/**
 * Workflow Auto Commit — pre-save stage (re-export)
 *
 * Kept so existing importers and their `mock.module` paths keep working.
 * The implementation lives in services/workflow/ci-repair-round/presave-checks.ts.
 */
// NOTE: Body moved to the services layer (task 1599): the CI-repair round
// screens and commits its fix from services/, which must not import routes/.
export * from '../../services/workflow/ci-repair-round/presave-checks';
