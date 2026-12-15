/**
 * log-health-suppression-rules-agent-output
 *
 * Suppression rules for lines that only echo an agent process's own output or
 * exit. What the agent ran and how it ended is already recorded on its task and
 * execution; filed as concerns they were noise (2026-12-05 cleanup).
 */
import type { Suppression } from './log-health-suppressions-types';

/** Agent stdout/stderr echoes and CLI exits mirrored into the backend log. */
export const AGENT_OUTPUT_SUPPRESSIONS: Suppression[] = [
  {
    test: /^\[ExecLog:#\] \[stderr\] \[Command\]/,
    because:
      'エージェントが実行したコマンドの標準エラーをそのまま写した行 — 実行の記録に残っており、バックエンドの欠陥ではない',
  },
  {
    test: /^プロセスがコード # で終了しました/,
    because:
      'エージェントの CLI の終了コード — 結果は実行とタスクの記録で扱われ、ログの行として起票しても直す対象を指さない',
  },
];
