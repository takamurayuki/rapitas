/**
 * role-route-types
 *
 * Input and output shapes of role routing (role-route-inputs.ts). Types only.
 */
import type { RouteShortfall } from '../ai/route-shortfall';

/** The task fields routing needs. Accepts any richer record. */
export interface RoleRouteTask {
  title: string;
  description?: string | null;
  labels?: unknown;
  themeId?: number | null;
}

/** Outcome of a routing decision. */
export interface RoleRouteResult {
  /** Model id to run with. Never empty — falls back to the `sonnet` alias. */
  modelId: string;
  /** Structured log/audit payload describing how it was chosen. */
  details: Record<string, unknown>;
  /**
   * Set when the chosen model misses the route's requirement (floor, role
   * suitability, no candidates, excluded provider). The phase may still run —
   * that is the caller's decision — but a review role's verdict on such a
   * model is not accepted as a verification (verifier-eligibility.ts).
   */
  constraintShortfall?: RouteShortfall;
  /** True when routing itself failed and `modelId` is the bare fallback alias. */
  routingFailed?: boolean;
}
