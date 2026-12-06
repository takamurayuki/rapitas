/**
 * OrganizeConfig
 *
 * Every tunable of the automatic folder organizer (nav78 design §3.3, §3.5)
 * in one place: the similarity threshold and margin, the folder-fit bonuses,
 * the group floor (Q3 = (b): two notes), the per-run caps, the failure hold,
 * and the fixed vocabularies the run record uses. These are the design's
 * initial values, to be tuned against real data in stage 2 (§6).
 *
 * Not responsible for any computation — see classify/ and organize-run.
 */

/** θ: the lowest similarity / folder fit that counts as "the same line" (§3.3). */
export const ORGANIZE_THRESHOLD = 0.4;

/** δ: the runner-up folder must trail the best one by more than this (§3.3). */
export const ORGANIZE_MARGIN = 0.05;

/** fit(n, F) averages the top this-many similarities to the folder's notes (§3.3). */
export const FOLDER_FIT_TOP_K = 3;

/** Bonus when the note shares a tag with at least half of the folder's notes (§3.3). */
export const FOLDER_FIT_TAG_BONUS = 0.05;

/** Bonus when the note's docType is the folder's single most common one (§3.3). */
export const FOLDER_FIT_DOCTYPE_BONUS = 0.03;

/** Q3 = (b): a new folder is made only for a group of at least this many notes. */
export const MIN_GROUP_SIZE = 2;

/** New folders one run may create (§3.3「作る順と上限」). */
export const MAX_NEW_FOLDERS_PER_RUN = 5;

/** Successful moves one run may write — the move budget (§3.5 進め方2). */
export const MOVE_CAP = 100;

/** Moves with a failure history one run may try (§3.5 後半). */
export const RETRY_CAP = 20;

/** failCount at which a note is held instead of tried (§3.5 保留). */
export const HOLD_FAIL_COUNT = 3;

/** How long a held note stays held while its content does not change (§3.5). */
export const HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/** Consecutive failures of history-free moves that abort the run (§3.5). */
export const ABORT_AFTER_CONSECUTIVE_FAILURES = 10;

/** A `running` run row older than this without finishedAt reads as failed (§3.5). */
export const STALE_RUN_MS = 60 * 60 * 1000;

/**
 * The scheduled run's spacing and failure window (§3.5 定期実行の間引き): no
 * scheduled run within this long of the last succeeded / partial scheduled
 * run's startedAt (exactly this long included), and none while the window
 * holds SCHEDULED_FAILURE_LIMIT failed scheduled runs started less than this
 * long ago.
 */
export const SCHEDULED_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Failed scheduled runs within SCHEDULED_INTERVAL_MS that stop further tries (§3.5). */
export const SCHEDULED_FAILURE_LIMIT = 3;

/** How many notes of a group are shown to the namer, and how much of each body. */
export const NAMING_SAMPLE_NOTES = 8;
export const NAMING_EXCERPT_CHARS = 200;

/** Longest generated folder name kept (the folder service allows 100). */
export const GENERATED_FOLDER_NAME_MAX = 30;

/**
 * The only `source` values the organizer may move (§3.1 condition 5: an
 * allow-list, so a source added later is excluded until it is listed here).
 */
export const ORGANIZE_SOURCES = ['manual', 'chat'] as const;
export type OrganizeSource = (typeof ORGANIZE_SOURCES)[number];

/** What started a run. `scheduled` is stage 3's; stage 2 only writes `manual`. */
export const ORGANIZE_TRIGGERS = ['manual', 'scheduled'] as const;
export type OrganizeTrigger = (typeof ORGANIZE_TRIGGERS)[number];

/** NoteOrganizeRun.status values (§3.5「結果の値」). */
export const ORGANIZE_RUN_STATUSES = ['running', 'succeeded', 'partial', 'failed'] as const;
export type OrganizeRunStatus = (typeof ORGANIZE_RUN_STATUSES)[number];

/**
 * Why a note was carried over to a later run (§3.5 持ち越しの種類). A note is
 * counted under the first reason it hits, once per run.
 */
export const ORGANIZE_DEFERRED_REASONS = [
  'move_cap',
  'folder_cap',
  'naming_failed',
  'name_conflict',
  'seed_failed',
  'retry_cap',
  'failure_held',
  'aborted',
] as const;
export type OrganizeDeferredReason = (typeof ORGANIZE_DEFERRED_REASONS)[number];
