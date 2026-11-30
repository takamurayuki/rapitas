/**
 * strip-repair-feedback
 *
 * Removes the machine-appended repair-feedback block from a workflow file before
 * it is shown. The block is the backend's instruction to the repair implementer
 * (services/workflow/verify-repair-feedback-content.ts), not part of the report.
 * Not responsible for what is stored: the file itself keeps the block.
 */

const REPAIR_FEEDBACK_BLOCK_RE =
  /\n?<!--\s*repair-feedback:start\s*-->[\s\S]*?<!--\s*repair-feedback:end\s*-->\n?/gi;

/**
 * Content without repair-feedback blocks, for display only.
 *
 * @param content - Raw workflow file text / 保存されている本文
 * @returns Text with every complete block removed / 差し戻し指示のかたまりを外した本文
 */
export function stripRepairFeedback(content: string): string {
  // A start marker with no end is left alone: cutting to the end of the file
  // could hide the report itself.
  return content.replace(REPAIR_FEEDBACK_BLOCK_RE, '\n').replace(/\n{3,}$/, '\n');
}
