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

/** Children of the `security` caller that reports cite by their bare name. */
const SECURITY_CHILDREN = ['zizmor', 'osv-scanner'];
/** Every job of the shared kit, so an override can name one the gates file does not list. */
const SECURITY_KIT_JOBS = [...SECURITY_CHILDREN, 'gitleaks', 'actionlint', 'codeql'];

interface GateEntry {
  name: string;
  mode: string;
  job?: unknown;
}

/** Check names split by whether they block, or null when the file cannot be read. */
function readCheckNames(
  file: string,
): Pick<
  VerifyExemptionContext,
  'requiredNames' | 'nonRequiredNames' | 'blockedCallerNames'
> | null {
  // Validates the shape and yields the same blocking set the auto-merge uses.
  const blocking = loadQualityGateBlockingChecks(file);
  if (!blocking.ok) return null;
  const { checks } = JSON.parse(readFileSync(file, 'utf8')) as { checks: GateEntry[] };
  const blockingNames = new Set(blocking.names);
  // 2回の読み取りで必須一覧が変わった場合、異なる版の判定材料を混ぜず免除を止める。
  const currentBlocking = new Set(
    checks.filter((c) => c.mode === 'required' || c.mode === 'conditional').map((c) => c.name),
  );
  if (
    currentBlocking.size !== blockingNames.size ||
    [...currentBlocking].some((name) => !blockingNames.has(name))
  ) {
    return null;
  }
  // The env override may only make the judgement stricter, so it only adds.
  const override = (process.env.RAPITAS_AUTOMERGE_CHECKS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // 判定側と同じ正規化で上書き指定を照合し、表示名と job 名の双方に反映する。
  const key = (name: string) => name.normalize('NFKC').trim().toLowerCase();
  const requiredKeys = new Set([...blocking.names, ...override].map(key));
  const requiredNames = [...new Set([...blocking.names, ...override])];
  // `<caller> / ... / <child>` entries gate one child each, not the whole caller.
  const isSecurityChild = (c: GateEntry) =>
    typeof c.job === 'string' && key(c.job) === SECURITY_CALLER && c.name.includes(' / ');
  let childRequired = false;
  for (const check of checks) {
    const job = typeof check.job === 'string' ? check.job : '';
    const byJob = requiredKeys.has(key(job));
    if (!byJob && !requiredKeys.has(key(check.name))) continue;
    requiredNames.push(check.name);
    const child = isSecurityChild(check);
    if (child) {
      childRequired = true;
      // Reports often cite the bare child name, so it has to count as required too.
      requiredNames.push(check.name.split(' / ').pop() as string);
    }
    // A child promoted by its own name says nothing about its siblings.
    if (job && (byJob || !child)) requiredNames.push(job);
  }
  // An override can require one child by its short name or any `security / ...` path.
  const childKeys = new Set(
    [
      ...SECURITY_KIT_JOBS,
      ...checks.filter(isSecurityChild).map((c) => c.name.split(' / ').pop() as string),
    ].map(key),
  );
  for (const name of override) {
    const path = key(name)
      .split('/')
      .map((s) => s.trim());
    const child = path[path.length - 1];
    if (!childKeys.has(child) && !(path.length > 1 && path[0] === SECURITY_CALLER)) continue;
    childRequired = true;
    requiredNames.push(child);
  }
  // 親を必須化した場合、裸の子名にも必須指定を伝播させる。明示語でも免除しない。
  if (requiredNames.some((name) => key(name) === SECURITY_CALLER)) {
    requiredNames.push(...SECURITY_CHILDREN);
  }
  for (const name of requiredNames) requiredKeys.add(key(name));
  const advisoryChecks = checks.filter((c) => c.mode === 'advisory');
  const advisory = advisoryChecks.map((c) => c.name);
  // 表示名が変わっても job 名で呼び出し元を識別し、子の検査へ適用する。
  if (
    advisoryChecks.some(
      (c) =>
        key(c.name) === SECURITY_CALLER ||
        (typeof c.job === 'string' && key(c.job) === SECURITY_CALLER),
    )
  ) {
    advisory.push(SECURITY_CALLER, ...SECURITY_CHILDREN);
  }
  // A bare `security` row does not say which child failed, so with a required child it counts.
  const callerKeys = new Set(
    childRequired
      ? [
          SECURITY_CALLER,
          ...advisoryChecks
            .filter(
              (c) =>
                typeof c.job === 'string' && key(c.job) === SECURITY_CALLER && !isSecurityChild(c),
            )
            .map((c) => key(c.name)),
        ]
      : [],
  );
  const nonRequiredNames = advisory.filter(
    (name) => !requiredKeys.has(key(name)) && !callerKeys.has(key(name)),
  );
  // Leaving the caller off the advisory list is not enough: wording would still excuse its row.
  return { requiredNames, nonRequiredNames, blockedCallerNames: [...callerKeys] };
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
