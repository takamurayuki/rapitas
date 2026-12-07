/**
 * repair-scope-guidance
 *
 * The one line of a repair round's instructions that says which files may be
 * changed outside plan.md, shared by the verify and CI repair feedback.
 *
 * NOTE: Both used to say 「plan.md 記載外のファイルは変更しない」, which
 * contradicts CLAUDE.md (only protected paths stop; the plan-scope check is
 * advisory). Implementers asked before every such fix — at least 13 tasks on
 * 2026-12-01〜08, each waiting for an answer.
 */

/** Which files a repair may change outside plan.md, and how to record it. */
export const REPAIR_SCOPE_LINE =
  '- plan.md に無い保護パス（services/agents/verification/、services/workflow/ の ' +
  'completion-gate・phase-output-validator・verify-self-repair・phase-critic で始まるファイル、' +
  '.github/workflows/、.husky/、scripts/ の pre-commit-check・auto-fix-commit・primary-guard-hook）は変更しない。' +
  'それ以外のファイルは、失敗を直すのに必要なら plan.md に無くても質問せずに変更し、' +
  'verify.md の変更ファイルの表にファイルと理由を書く。';
