/**
 * selection-reuse-types
 *
 * Shared shapes of the selection reuse (task 1673): what the parallel filter
 * records while it judges (the facts a saved "nothing selectable" result
 * depends on beyond the fingerprint) and the context it hands to the reuse.
 * Kept free of imports so parallel-filter can use it without a cycle.
 */

/** One import-relation answer the filter got. */
export interface ImportFact {
  cwd: string;
  a: string[];
  b: string[];
  related: boolean;
}

/** What one filter run read besides the fingerprint's rows. */
export interface FilterFacts {
  /** A read inside the filter failed; the result must not be saved. / 読み取り失敗 */
  degraded: boolean;
  /** Task ids named as dependencies in a text → the status read (null = no row). */
  dependencyStatuses: Map<number, string | null>;
  /** Folder → the "broad folder" answer (depends on the working tree). */
  broadDirectories: Map<string, boolean>;
  /** Import-relation answers (depend on the working tree). */
  imports: ImportFact[];
  /** Tasks whose plan read returned null. / 計画が null だったタスク */
  planNullTaskIds: Set<number>;
}

/** One running task the filter compares candidates with. */
export interface ReuseOpponent {
  taskId: number;
  sameTheme: boolean;
}

/** Context a parallel filter carries for the reuse (`filter.reuseContext`). */
export interface FilterReuseContext {
  opponents: ReuseOpponent[];
  cwd: string | null;
  facts: FilterFacts;
  /** Re-ask the import relation without any cache. / キャッシュ無しの import 判定 */
  recheckImport: (cwd: string, a: string[], b: string[]) => Promise<boolean>;
  /** A fresh (uncached) broad-folder check. / キャッシュ無しの広さ判定 */
  recheckBroad: (cwd: string) => (dir: string) => boolean;
}

/**
 * Empty facts.
 *
 * @returns A fresh record / 空の記録
 */
export function emptyFilterFacts(): FilterFacts {
  return {
    degraded: false,
    dependencyStatuses: new Map(),
    broadDirectories: new Map(),
    imports: [],
    planNullTaskIds: new Set(),
  };
}

/**
 * Context for a selection that runs without a parallel filter of its own
 * (head with no peer theme): nothing to compare, nothing on the working tree.
 *
 * @returns A context with no opponents / 相手なしの文脈
 */
export function noOpponentReuseContext(): FilterReuseContext {
  return {
    opponents: [],
    cwd: null,
    facts: emptyFilterFacts(),
    recheckImport: async () => false,
    recheckBroad: () => () => false,
  };
}
