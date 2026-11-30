/**
 * implementation-summary.types
 *
 * Response of GET /workflow/tasks/:taskId/implementation. Mirrors the backend's
 * services/workflow/implementation-summary.
 */

export interface ImplementationFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number | null;
  deletions: number | null;
}

export interface ImplementationVerification {
  runId: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  ok: boolean | null;
  unverifiable: boolean;
  finishedAt: string | null;
  stale: boolean | null;
  checkCounts: { passed: number; failed: number; unknown: number } | null;
  testPassed: number | null;
  testFailed: number | null;
  tests: { command: string; exitCode: number | null }[];
  checks: {
    name: string;
    ran: boolean;
    ok: boolean;
    indeterminate?: boolean;
    unverifiable?: boolean;
    errorCount: number;
    advisory: boolean;
    details: string;
  }[];
}

export interface ImplementationSummary {
  taskId: number;
  files: {
    source: 'worktree' | 'pull_request' | 'none';
    items: ImplementationFile[];
    error: string | null;
  };
  plan: {
    status: 'ok' | 'no_plan' | 'no_files' | 'unknown';
    untouched: string[];
    unplanned: string[];
  };
  commits: {
    source: 'worktree' | 'pull_request' | 'record' | 'none';
    items: { sha: string; subject: string }[];
    error: string | null;
  };
  branch: string | null;
  pullRequest: { number: number; url: string; state: string; ciStatus: string } | null;
  verification: ImplementationVerification | null;
}
