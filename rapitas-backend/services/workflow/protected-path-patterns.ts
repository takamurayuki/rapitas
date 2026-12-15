/**
 * protected-path-patterns
 *
 * The protected paths (the list in .claude/CLAUDE.md, plus prisma/schema/) as
 * regular expressions, shared by the plan hold and the review diff-kind
 * classifier. Deliberately import-free so a classifier can use it without
 * pulling in the database. Not responsible for reading plans or diffs.
 */

/** Directories protected as a whole. */
export const PROTECTED_DIR_RE =
  /(^|\/)(services\/agents\/verification|\.github\/workflows|\.husky|prisma\/schema)(\/|$)/;

/** Name prefixes protected inside a directory. */
export const PROTECTED_PREFIX_RE =
  /(^|\/)(services\/workflow\/(completion-gate|phase-output-validator|verify-self-repair|phase-critic)|scripts\/(pre-commit-check|auto-fix-commit|primary-guard-hook))/;
