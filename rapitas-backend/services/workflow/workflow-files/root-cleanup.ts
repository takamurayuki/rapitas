/**
 * Workflow Root Cleanup
 *
 * Deletes workflow-looking files a CLI agent left in the project root instead
 * of saving through the workflow API. Split out of workflow-file-utils.ts
 * (300-line rule); that module re-exports this function.
 */
import { createLogger } from '../../../config/logger';

// NOTE: logger name kept as 'workflow-file-utils' so existing log filters still match.
const log = createLogger('workflow-file-utils');

/**
 * Remove leftover workflow-related files from the project root.
 *
 * CLI agents sometimes write files to the project root instead of saving via
 * the workflow API. This cleanup runs after each CLI agent execution.
 *
 * @param taskId - The task ID (currently unused but retained for future logging). / タスクID
 */
export async function cleanupRootWorkflowFiles(_taskId: number): Promise<void> {
  const fs = await import('fs');
  const path = await import('path');

  const projectRoot = process.cwd();

  // File patterns to delete
  const workflowPatterns = [
    /^.*research.*\.md$/i,
    /^.*plan.*\.md$/i,
    /^.*verify.*\.md$/i,
    /^.*question.*\.md$/i,
    /^.*implementation.*\.md$/i,
    /^.*temp.*\.md$/i,
    /^.*research.*\.json$/i,
    /^.*verify.*\.json$/i,
    'implementation_verify.md',
    'temp_research.md',
    'research_content.json',
    'verify_content.md',
    'API_OPTIMIZATION_GUIDE.md',
    'SCREENSHOT_OPTIMIZATION_CHANGES.md',
  ];

  try {
    const files = await fs.promises.readdir(projectRoot);

    for (const file of files) {
      const filePath = path.join(projectRoot, file);
      const stat = await fs.promises.stat(filePath);

      // Skip directories
      if (stat.isDirectory()) continue;

      let shouldDelete = false;

      for (const pattern of workflowPatterns) {
        if (typeof pattern === 'string') {
          if (file === pattern) {
            shouldDelete = true;
            break;
          }
        } else if (pattern instanceof RegExp) {
          if (pattern.test(file)) {
            shouldDelete = true;
            break;
          }
        }
      }

      if (shouldDelete) {
        log.info(`[WorkflowFileUtils] Cleaning up root file: ${file}`);
        await fs.promises.unlink(filePath);
      }
    }
  } catch (error) {
    log.warn(`[WorkflowFileUtils] Cleanup error: ${error}`);
    // Warn only, do not throw
  }
}
