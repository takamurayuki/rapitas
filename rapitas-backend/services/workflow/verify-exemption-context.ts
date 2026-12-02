/**
 * verify-exemption-context
 *
 * Reads what nonrequired-failure.ts judges with: the check names of the target
 * repository's .github/quality-gates.json and the task's acceptance criteria.
 * Reads the task's repository, never its worktree, so an implementer cannot
 * loosen the verdict by editing the list.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { resolveAcceptanceCriteria } from '../agents/verification/acceptance-self-check';
import { createLogger } from '../../config/logger';
import { loadQualityGateBlockingChecks } from './quality-gates-definition';
import { SECURITY_CALLER } from './nonrequired-failure';
import type { VerifyExemptionContext } from './verify-claim';

const log = createLogger('verify-exemption-context');

/** Children of the advisory `security` caller, which have no entry of their own. */
const SECURITY_CHILDREN = ['zizmor', 'osv-scanner'];

interface GateEntry {
  name: string;
  mode: string;
  job?: unknown;
}

/** Check names split by whether they block, or null when the file cannot be read. */
function readCheckNames(
  file: string,
): Pick<VerifyExemptionContext, 'requiredNames' | 'nonRequiredNames'> | null {
  // Validates the shape and yields the same blocking set the auto-merge uses.
  const blocking = loadQualityGateBlockingChecks(file);
  if (!blocking.ok) return null;
  const { checks } = JSON.parse(readFileSync(file, 'utf8')) as { checks: GateEntry[] };
  const blockingNames = new Set(blocking.names);
  const jobs = checks
    .filter((c) => blockingNames.has(c.name))
    .map((c) => c.job)
    .filter((job): job is string => typeof job === 'string' && job !== '');
  // The env override may only make the judgement stricter, so it only adds.
  const override = (process.env.RAPITAS_AUTOMERGE_CHECKS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const requiredNames = [...new Set([...blocking.names, ...jobs, ...override])];
  const advisory = checks.filter((c) => c.mode === 'advisory').map((c) => c.name);
  if (advisory.includes(SECURITY_CALLER)) advisory.push(...SECURITY_CHILDREN);
  const nonRequiredNames = advisory.filter((name) => !requiredNames.includes(name));
  return { requiredNames, nonRequiredNames };
}

/**
 * Load the exemption context for a task. Never throws.
 *
 * @param taskId - Task the report belongs to. / 対象タスクID
 * @returns undefined when anything is missing or unreadable (exempt nothing). / 取得できなければ undefined
 */
export async function loadVerifyExemptionContext(
  taskId: number,
): Promise<VerifyExemptionContext | undefined> {
  try {
    const { prisma } = await import('../../config/database');
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        workingDirectory: true,
        acceptanceCriteria: true,
        description: true,
        theme: { select: { workingDirectory: true } },
      },
    });
    const dir = task?.workingDirectory || task?.theme?.workingDirectory;
    if (!task || !dir || !isAbsolute(dir)) return undefined;
    const names = readCheckNames(join(dir, '.github', 'quality-gates.json'));
    const criteria = resolveAcceptanceCriteria(task);
    if (!names || criteria.length === 0) return undefined;
    return { ...names, criteria };
  } catch (err) {
    log.warn({ err, taskId }, 'Exemption context unavailable; every finding counts');
    return undefined;
  }
}
