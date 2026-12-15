/**
 * result-pipeline-resume
 *
 * Starts the commit/PR pipeline for the answer to the result question (#1919). Lives in the
 * route layer because the services layer may not import the routes; imported on use.
 */
import type { ResumePipeline } from '../../../../services/workflow/screen-mock/screen-mock-result-answer';

/**
 * Run the verify commit/PR pipeline once, past the result gate.
 *
 * @param params - Stored pipeline inputs / 保存してあったパイプラインの入力
 * @returns The pipeline outcome / パイプラインの結果
 */
export const resumeResultPipeline: ResumePipeline = async (params) => {
  const { runVerifyCommitPrPipeline } = await import('../file-save/verify-commit-pr-pipeline');
  return runVerifyCommitPrPipeline(params);
};
