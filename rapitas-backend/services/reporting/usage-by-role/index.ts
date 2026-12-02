/**
 * usage-by-role
 *
 * Public surface of the weekly role x model x provider usage aggregation.
 */
export { aggregateUsage, classifyProvider, classifyRole } from './usage-aggregate-core';
export { collectUsageReport } from './usage-aggregate-collect';
export {
  appendUsageSection,
  formatUsageSection,
  loadUsageSummary,
} from './usage-aggregate-section';
export type { UsageGroupRow, UsageMax, UsageReport, UsageRow } from './usage-aggregate-types';
