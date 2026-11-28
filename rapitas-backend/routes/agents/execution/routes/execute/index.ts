/**
 * execution/execute
 *
 * Stages of POST /tasks/:id/execute split out of execute-route.ts: pre-session
 * checks, agent/model selection (with the budget dispatch guard) and the
 * instruction build.
 */
export {
  checkExecutePreconditions,
  runExecuteSetup,
  prepareExecutionDependencies,
  type ExecuteRequestBody,
  type ExecuteStop,
} from './execute-preconditions';
export { selectExecutionAgent, type ExecutionAgentChoice } from './execute-agent-selection';
export { buildExecuteInstruction } from './execute-instruction';
