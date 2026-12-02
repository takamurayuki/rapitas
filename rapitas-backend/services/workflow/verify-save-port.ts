/**
 * verify-save-port
 *
 * The workflow-file save an in-process verifier hands its verify.md to, as an
 * injected dependency: the implementation (handleSaveFile) lives in routes/ and
 * registers itself when that module loads. Not responsible for saving anything.
 *
 * NOTE: An injection instead of an import because services must not import
 * routes (import-graph rule services-must-not-import-routes), dynamic imports
 * included. Same shape as publish/override-publisher.ts.
 */

/** The in-process form of PUT /workflow/tasks/:taskId/files/:fileType. */
export type VerifyFileSaver = (ctx: {
  params: { taskId: string; fileType: string };
  body: unknown;
  set: { status: number };
  assertOwnership?: () => void;
}) => Promise<unknown>;

let saver: VerifyFileSaver | null = null;

/**
 * Register the save implementation (called by the routes layer at load).
 *
 * @param next - The save handler / 保存処理
 */
export function registerVerifyFileSaver(next: VerifyFileSaver): void {
  saver = next;
}

/**
 * The registered save implementation.
 *
 * @returns The save handler / 保存処理
 * @throws {Error} When the routes layer was never loaded — a verify.md must not
 *   be saved without its gates / 未登録の場合（関門なしでは保存しない）
 */
export function getVerifyFileSaver(): VerifyFileSaver {
  if (!saver) throw new Error('verify.md の保存処理が登録されていません');
  return saver;
}
