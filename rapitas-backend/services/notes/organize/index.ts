/**
 * notes/organize
 *
 * Barrel for the automatic folder organizer (nav78 §3): the manual run, the
 * latest-run read, the shared in-process guard, and the release helper the
 * human placement paths call, and the scheduled step of the hourly notes job
 * (stage 3), which reuses `tryStartOrganize` and `runNoteOrganize`.
 */
export * from './organize-config';
export * from './organize-guard';
export * from './organize-release';
export { latestRun, type OrganizeRunView, type DeferredReasons } from './organize-record';
export {
  organizeNotesNow,
  runNoteOrganize,
  OrganizePlanError,
  type OrganizeOptions,
  type OrganizeResult,
} from './organize-run';
export type { FolderNamer, FolderNamingInput } from './organize-naming';
export type { MovedNote } from './organize-executor';
export {
  runScheduledNoteOrganize,
  scheduledRunDecision,
  type ScheduledOrganizeOptions,
  type ScheduledOutcome,
} from './organize-scheduled';
export {
  isNoteOrganizeScheduledEnabled,
  noteOrganizeScheduledEnabledOf,
} from './organize-schedule-setting';
