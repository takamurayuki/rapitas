/**
 * process-kill
 *
 * Barrel for identity-verified kills, the agent kill-command audit and the
 * phase-end residue sweep.
 */
export {
  killVerified,
  killVerifiedSync,
  killChildTreeVerified,
  killChildTreeVerifiedAsync,
  getSpawnIdentity,
  recordSpawnIdentity,
  spawnIdentity,
  IDENTITY_WAIT_MS,
} from './verified-kill';
export type {
  ChildKillOptions,
  ExactIdentity,
  KillDeps,
  KillReport,
  KillRequest,
  SpawnRecord,
  ProcessIdentity,
  ProcessRow,
  ProcessTable,
} from './verified-kill';
export { auditAgentCommand, auditToolInput, detectKillCommand } from './kill-command-audit';
export { sweepPhaseResidue } from './phase-residue-sweep';
