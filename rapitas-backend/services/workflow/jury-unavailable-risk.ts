/**
 * jury-unavailable-risk
 *
 * Decides whether a change is high-risk when the review jury could not decide
 * (every seat unavailable, or the review itself errored), from EVIDENCE: the
 * paths the diff actually changes, then research.md's own リスク判定 and the
 * files plan.md declares (risk-evidence.ts). The keyword detector over the
 * task's prose is used only when no evidence exists at all.
 * Not responsible for what happens to a high-risk change (the review hold).
 *
 * A diff of the process-stopping machinery, or of the hook that refuses kill
 * commands, is also high here: a defect there can stop the backend or the dev
 * parent process, so nobody-reviewed must not proceed. NOTE: kept out of
 * risk-evidence.ts on purpose — that predicate also drives model routing.
 *
 * Why: this decision used to be detectHighRisk over title + description + plan
 * alone, while routing had already moved to evidence first (task 661 measured
 * every prose-floor premium pick it inspected as a false positive). The same
 * work could be "high risk" for the jury and "low risk" for routing.
 */
import { detectHighRisk } from './risk-detection';
import { isRiskyDeclaredPath, resolveRiskFromEvidence } from './risk-evidence';

/** Repo-root directories whose every file belongs to process stopping (lowercase). */
export const PROCESS_STOP_DIRS: readonly string[] = [
  'scripts/process-kill/',
  'rapitas-backend/services/agents/process-kill/',
  'rapitas-backend/services/agents/process-reap/',
];

/**
 * Single files whose main job is stopping processes, choosing or protecting the
 * targets, recording their identity, or refusing kill commands (lowercase).
 */
export const PROCESS_STOP_FILES: readonly string[] = [
  'scripts/primary-guard-hook.cjs',
  'rapitas-backend/services/agents/claude-code/agent-guard-settings.ts',
  'rapitas-backend/services/agents/process-tree-kill.ts',
  'rapitas-backend/services/agents/safe-kill-targets.ts',
  'rapitas-backend/services/agents/agent-process-tracker.ts',
  'rapitas-backend/services/agents/agent-process-tracker-protection.ts',
  'rapitas-backend/services/agents/backend-process-identity.ts',
  'rapitas-backend/services/agents/agent-reap.ts',
  'rapitas-backend/services/agents/descendant-tracker.ts',
  'rapitas-backend/services/agents/descendant-worktree-record.ts',
  'rapitas-backend/services/agents/verification/runtime-smoke/runtime-process-stop.ts',
  'rapitas-backend/services/agents/verification/runtime-smoke/runtime-process-identity.ts',
  'rapitas-backend/utils/ai-client/aux-cli-cleanup.ts',
  'rapitas-backend/services/system/owner-watch.ts',
  'rapitas-backend/scripts/dev/port-utils.ts',
  'rapitas-desktop/scripts/dev-stop.cjs',
  'rapitas-desktop/scripts/dev-owner.cjs',
  'rapitas-desktop/scripts/dev-owner-identity.cjs',
  'rapitas-desktop/scripts/dev-established-cleanup.cjs',
  'rapitas-desktop/scripts/orphan-worktree-trees.cjs',
  'rapitas-desktop/scripts/dev-stack/port-kill.cjs',
  'rapitas-desktop/scripts/dev-stack/port-free.cjs',
  'rapitas-desktop/scripts/dev-stack/ghost-socket.cjs',
  'rapitas-desktop/scripts/dev-stack/stray-bun.cjs',
  'rapitas-desktop/scripts/dev-stack/stray-helpers.cjs',
  'rapitas-desktop/scripts/dev-stack/pid-files.cjs',
  'rapitas-desktop/scripts/dev-stack/process-identity.cjs',
  'rapitas-desktop/scripts/dev-stack/lifecycle/shutdown.cjs',
  'rapitas-desktop/scripts/dev-stack/backend/stop.cjs',
];

// Prefix match for directories, exact match for files: a look-alike name must
// not park an unrelated change.
function isProcessStopPath(raw: string): boolean {
  const p = raw.split('\\').join('/').toLowerCase();
  return PROCESS_STOP_DIRS.some((d) => p.startsWith(d)) || PROCESS_STOP_FILES.includes(p);
}

/** Where the decision came from, recorded with the review for auditing. */
export type JuryRiskSource =
  | 'diff_paths'
  | 'research_verdict'
  | 'declared_files'
  | 'evidence_clear'
  | 'keyword_fallback';

/** The risk decision for an undecided review. */
export interface JuryUnavailableRisk {
  high: boolean;
  reason: string;
  source: JuryRiskSource;
  /** Changed or declared paths that made it high, when path-based. */
  files?: string[];
}

/**
 * Resolve the risk of a change whose review could not be decided.
 *
 * @param input.changedFiles - Paths in the reviewed diff, when it was read / 差分の変更パス
 * @param input.researchContent - research.md body / research.md 本文
 * @param input.planContent - plan.md body / plan.md 本文
 * @param input.title - Task title (keyword fallback only) / タスク名
 * @param input.description - Task description (keyword fallback only) / 説明
 * @returns The decision and its source / 判定と根拠の出所
 */
export function resolveJuryUnavailableRisk(input: {
  changedFiles?: readonly string[] | null;
  researchContent?: string | null;
  planContent?: string | null;
  title?: string | null;
  description?: string | null;
}): JuryUnavailableRisk {
  const risky = (input.changedFiles ?? []).filter(
    (f) => isRiskyDeclaredPath(f) || isProcessStopPath(f),
  );
  if (risky.length > 0) {
    return {
      high: true,
      reason: `the diff changes high-risk paths (${risky.slice(0, 3).join(', ')})`,
      source: 'diff_paths',
      files: risky,
    };
  }

  const evidence = resolveRiskFromEvidence({
    researchContent: input.researchContent,
    planContent: input.planContent,
  });
  if (evidence) {
    return {
      high: evidence.high,
      reason: evidence.reason,
      source: evidence.source,
      ...(evidence.files ? { files: evidence.files } : {}),
    };
  }

  const keyword = detectHighRisk({
    text: `${input.title ?? ''}\n${input.description ?? ''}`,
    planContent: input.planContent ?? undefined,
  });
  return {
    high: keyword.high,
    reason: keyword.reason ?? 'no evidence; keyword detector found no high-risk signal',
    source: 'keyword_fallback',
  };
}
