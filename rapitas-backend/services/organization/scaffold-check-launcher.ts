/**
 * scaffold-check-launcher
 *
 * Starts the install/check run for a freshly generated project without waiting for it, and
 * records `running` first so a task filed meanwhile can say the result is not yet known.
 * It never throws: the check is an add-on and must not break theme creation.
 */
import { createLogger } from '../../config/logger';
import { writeScaffoldCheckRecord, type ScaffoldCheckRecord } from './scaffold-check-record';
import { runScaffoldCheck } from './scaffold-check-runner';

const log = createLogger('organization:scaffold-check');

/**
 * Writes the `running` record, then runs the check in the background and stores the result.
 *
 * @param projectPath - Generated project root / 生成プロジェクトのルート
 * @returns Nothing; returns before the check finishes / 検査の完了を待たずに戻る
 */
export function launchScaffoldCheck(projectPath: string): void {
  const startedAt = Date.now();
  try {
    writeScaffoldCheckRecord(projectPath, { version: 1, status: 'running', startedAt, steps: [] });
  } catch (err) {
    // A record that cannot be written cannot be read either, so running the check is wasted.
    log.warn({ err, projectPath }, 'Scaffold check skipped: could not write the record');
    return;
  }
  void (async () => {
    try {
      writeScaffoldCheckRecord(projectPath, await runScaffoldCheck(projectPath));
    } catch (err) {
      log.warn({ err, projectPath }, 'Scaffold check crashed (non-fatal)');
      const failed: ScaffoldCheckRecord = {
        version: 1,
        status: 'failed',
        startedAt,
        finishedAt: Date.now(),
        reason: '検査が異常終了した',
        steps: [],
      };
      try {
        writeScaffoldCheckRecord(projectPath, failed);
      } catch {
        // Left as `running`; the reader turns it into failed after the stale window.
      }
    }
  })();
}
