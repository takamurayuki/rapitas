/**
 * project-bootstrap-scaffold-section
 *
 * Renders the recorded install/check result as a section of the environment-setup task body.
 * Not responsible for reading the record or for running the check.
 */

import type { ScaffoldCheckRecord } from './scaffold-check-record';

/**
 * Body section for a recorded install/check result.
 *
 * `running` is stated as undecided and never as passed: the task can be filed while the check
 * is still going, and a green-looking line there would send the agent past a real failure.
 *
 * @param rec - Record read from the project / プロジェクトから読んだ記録
 * @returns Markdown section / 本文の節
 */
export function scaffoldCheckSection(rec: ScaffoldCheckRecord): string {
  const head = '\n\n## 雛形の検査結果（install → lint → typecheck → test → build）\n\n';
  if (rec.status === 'running') {
    return `${head}検査は実行中で結果は未確定です。この時点では passed とも failed とも判断できません。\n`;
  }
  if (rec.status === 'not_run') {
    return `${head}検査は実行されませんでした（理由: ${rec.reason ?? '不明'}）。\n`;
  }
  const lines = rec.steps.map((s) => {
    const mark = s.status === 'passed' ? 'passed' : s.status === 'skipped' ? 'skipped' : 'failed';
    const code = s.status === 'failed' ? `、終了コード ${s.exitCode ?? '不明'}` : '';
    return `- ${s.name}: ${mark}（\`${s.command}\`、${s.durationMs}ms${code}）`;
  });
  const failed = rec.steps.find((s) => s.status === 'failed');
  if (rec.status === 'passed') {
    return `${head}結果: passed\n\n${lines.join('\n')}\n`;
  }
  const tail = failed?.outputTail
    ? `\n\n落ちた手順の出力の末尾:\n\n\`\`\`\n${failed.outputTail.replace(/```/g, "'''")}\n\`\`\``
    : '';
  const where = failed
    ? `落ちた手順: ${failed.name}（${failed.reason ?? '失敗'}）`
    : `理由: ${rec.reason ?? '不明'}`;
  return `${head}結果: failed。${where}。以降の手順は実行していません。\n\n${lines.join('\n')}${tail}\n`;
}
