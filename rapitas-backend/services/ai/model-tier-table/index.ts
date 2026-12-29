/**
 * model-tier-table
 *
 * Public entry point for the model tier table (the single source of truth for
 * model tiers, prices and role suitability) and the seat planner that assigns
 * review seats from it.
 */
export {
  MODEL_TIER_TABLE,
  TIER_ORDER,
  UNREGISTERED_TIER_CEILING,
  capUnregisteredTier,
  cliRouteOf,
  costPer1kOf,
  findModelEntry,
  getEffectiveTable,
  latestModelInFamily,
  isSuitableForRole,
  roleColumnOf,
  seatableEntries,
  strongerTier,
  tierAtLeast,
  tierRank,
  vendorOfProvider,
  type AnyTier,
  type CliRoute,
} from './tier-table';
export { compareVersions, latestOfFamily, parseModelId, type ParsedModelId } from './model-family';
export {
  MODEL_OVERRIDES_FILE,
  getModelOverridesDir,
  getModelOverridesPath,
  invalidateModelOverrides,
  readModelOverrides,
  setModelOverridesDirForTest,
  writeModelOverrides,
  type ModelOverrides,
} from './model-overrides-store';
export {
  appendModelOverrideHistory,
  MODEL_OVERRIDES_HISTORY_FILE,
  type ModelOverrideHistoryEntry,
} from './model-overrides-history';
export {
  executorRefOf,
  planSeats,
  UNVERIFIED_EXECUTOR,
  type ExecutorRef,
  type PlannedSeat,
  type SeatIndependence,
  type SeatPlan,
  type SeatRequirement,
  type SeatShortfall,
} from './seat-planner';
export { usableVendorsAmong, type VendorAvailability } from './usable-vendors';
export { resolveConfiguredVendors, type ConfiguredVendors } from './configured-vendors';
export { resolveExecutor, resolveExecutorModel } from './executor-model';
export type { ModelTierEntry, ModelVendor, RoleSuitability, TableTier } from './tier-table-types';
