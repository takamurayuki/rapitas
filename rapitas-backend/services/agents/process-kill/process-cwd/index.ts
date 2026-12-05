/**
 * process-cwd
 *
 * Working-directory based detection of phase leftovers (task 1612).
 */
export { findCwdResidue, type CwdResidueInput } from './cwd-residue';
export {
  readProcessCwds,
  type CwdReadResult,
  type CwdScriptRunner,
  type ProcessCwd,
} from './read-process-cwd';
