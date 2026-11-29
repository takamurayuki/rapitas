/**
 * self-check handler barrel
 *
 * Re-exports the implementer self-check endpoint handler (task 1583).
 */
export {
  handleSelfCheck,
  parseSelfCheckBody,
  invalidTestPaths,
  MIN_REASON_CHARS,
} from './self-check-handler';
