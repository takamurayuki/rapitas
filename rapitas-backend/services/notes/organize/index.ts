/**
 * notes/organize
 *
 * Barrel for the automatic folder organizer (nav78 §3): the manual run, the
 * latest-run read, the shared in-process guard, and the release helper the
 * human placement paths call. Stage 3's scheduled step is meant to reuse
 * `tryStartOrganize` and `runNoteOrganize` from here.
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
