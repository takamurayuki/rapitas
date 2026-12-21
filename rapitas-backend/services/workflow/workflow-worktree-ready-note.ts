/**
 * Workflow Worktree Ready Note
 *
 * Fixed prompt text telling an agent that the machine already ran
 * scripts/setup-worktree.cjs. Not responsible for running the script.
 */

// NOTE: The text must stay constant (no paths, no timestamps): a changing body
// would defeat the resume-prompt digest comparison and force full re-sends.
// It says "do not re-run" explicitly because the target repo's CLAUDE.md may
// still tell the agent to run the script on entering the worktree.
export const WORKTREE_READY_NOTE = {
  ja: `## 作業場所の準備は済んでいます
作業場所の準備（\`node scripts/setup-worktree.cjs\`）は、起動前に仕組みが実行し、成功を確認済みです。CLAUDE.md や AGENTS.md に「worktree に入ったら実行する」とあっても、走らせ直さないでください。`,
  en: `## Worktree setup is already done
The machine already ran the worktree setup (\`node scripts/setup-worktree.cjs\`) before launching you and confirmed it succeeded. Even if CLAUDE.md or AGENTS.md says to run it on entering the worktree, do not run it again.`,
} as const;
