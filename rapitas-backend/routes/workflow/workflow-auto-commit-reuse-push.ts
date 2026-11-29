/**
 * workflow-auto-commit-reuse-push (re-export)
 *
 * Kept so existing importers and their `mock.module` paths keep working.
 * The implementation lives in services/workflow/ci-repair-round/existing-pr-push.ts.
 */
// NOTE: Body moved to the services layer (task 1599): the CI-repair round
// pushes its fix from services/, which must not import routes/.
export * from '../../services/workflow/ci-repair-round/existing-pr-push';
