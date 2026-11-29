/**
 * log-excerpt
 *
 * Fetches the failed-step log tails of a PR's failing checks for the CI-repair
 * feedback. NOT responsible for writing the feedback (see ci-self-repair).
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { ghPath, readPrChecks } from '../auto-merge-checks';

const execAsync = promisify(exec);

/** Per-check tail budget for CI log excerpts injected into the feedback. */
const MAX_LOG_LINES_PER_CHECK = 50;
/** Total byte budget (across all checks) for CI log excerpts. */
const MAX_LOG_EXCERPT_BYTES = 8 * 1024;

/**
 * Fetch the failed-step log tails for the given failing checks via the gh CLI.
 * Fully fail-open: any gh error (per check or for the whole listing) degrades to
 * a smaller — possibly empty — excerpt, never an exception. The excerpt exists
 * because a bounced implementer previously got only check NAMES, leaving it
 * blind to CI-only failures it cannot reproduce locally (task 537 / PR #339).
 *
 * @param cwd - Repo working directory / リポジトリ作業ディレクトリ
 * @param prNumber - PR number / PR番号
 * @param failedChecks - Names of the failing checks. / 失敗チェック名
 * @returns Markdown sections (max 50 lines/check, 8KB total), '' when nothing
 *   could be fetched. / ログ抜粋（取得不能時は空文字列）
 */
export async function fetchFailedCheckLogExcerpt(
  cwd: string,
  prNumber: number,
  failedChecks: string[],
): Promise<string> {
  const checks = await readPrChecks(cwd, prNumber).catch(() => null);
  if (!checks) return '';
  const linkByName = new Map(checks.filter((c) => c.link).map((c) => [c.name, c.link as string]));

  const sections: string[] = [];
  let usedBytes = 0;
  for (const name of failedChecks) {
    const link = linkByName.get(name);
    // Only GitHub Actions details URLs (.../actions/runs/<runId>/job/<jobId>)
    // carry a job id we can feed to `gh run view --job` — skip external CI apps.
    const jobId = link?.match(/\/job\/(\d+)/)?.[1];
    if (!jobId) continue;

    let stdout: string;
    try {
      ({ stdout } = await execAsync(`${ghPath()} run view --job ${jobId} --log-failed`, {
        cwd,
        encoding: 'utf8',
      }));
    } catch {
      continue; // fail-open per check — one unreadable job must not drop the rest
    }

    const tail = stdout
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(-MAX_LOG_LINES_PER_CHECK)
      .join('\n');
    if (!tail) continue;
    let section = `### ${name}\n\`\`\`\n${tail}\n\`\`\``;
    const bytes = Buffer.byteLength(section, 'utf8');
    if (usedBytes + bytes > MAX_LOG_EXCERPT_BYTES) {
      // Trim the overflowing section into the remaining budget, then stop.
      const remaining = MAX_LOG_EXCERPT_BYTES - usedBytes;
      if (remaining > 0) {
        section = `${Buffer.from(section, 'utf8').subarray(0, remaining).toString('utf8')}\n…(truncated)`;
        sections.push(section);
      }
      break;
    }
    usedBytes += bytes;
    sections.push(section);
  }
  return sections.join('\n\n');
}
