/**
 * model-tier-table/tier-table-row-presets
 *
 * The check date and role sets shared by the tier table's data files.
 */
import type { RoleSuitability } from './tier-table-types';

/** Date the rows were read off the official pages; later rows state their own. */
export const CHECKED_AT = '2026-11-10';

/**
 * Premium and standard rows may fill every role. A row that must not review
 * uses NO_REVIEW_ROLES instead.
 */
export const ALL_ROLES: RoleSuitability = {
  execute: true,
  review: true,
  orchestrate: true,
  research: true,
};

/**
 * Economy rows never judge someone else's work: a reviewer must be at least
 * as capable as the usual implementer, and economy sits below it.
 */
export const ECONOMY_ROLES: RoleSuitability = {
  execute: true,
  review: false,
  orchestrate: false,
  research: true,
};

/**
 * Rows that do everything except review: adding one must not move a
 * verifier or jury seat before its review ability has been measured.
 */
export const NO_REVIEW_ROLES: RoleSuitability = {
  execute: true,
  review: false,
  orchestrate: true,
  research: true,
};
