/**
 * plan-breadth-records
 *
 * Transition causes of the declaration-breadth check, the hold that keeps a
 * broad plan from auto-approval, and the reason handed to the next planner
 * (task 1679). Not responsible for counting files or sending a plan back.
 */
import { createHash } from 'crypto';
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { MAX_FILES_PER_PATTERN, type BroadPattern } from './plan-breadth-check';

const log = createLogger('workflow:plan-breadth');

/** The plan was sent back for a broad declaration. */
export const PLAN_BREADTH_FAILED_CAUSE = 'plan_breadth_failed';
/** Still broad after the last bounce: the plan waits for a person. */
export const PLAN_BREADTH_EXHAUSTED_CAUSE = 'plan_breadth_exhausted';
/** A plan of a previously bounced task passed the check. */
export const PLAN_BREADTH_PASSED_CAUSE = 'plan_breadth_passed';
/** How many times a plan is sent back before a person is asked. */
export const MAX_PLAN_BREADTH_BOUNCES = 2;

/**
 * Hash identifying a plan body, ignoring surrounding whitespace.
 *
 * @param content - plan.md / 計画本文
 * @returns sha256 hex / sha256
 */
export const hashPlan = (content: string) =>
  createHash('sha256').update(content.trim()).digest('hex');

interface Row {
  cause?: string;
  toStatus?: string;
  metadata?: string | null;
  createdAt?: Date;
}

/** The newest matching row (or the one `skip` before it), only if it really has this cause. */
async function findByCause(
  taskId: number,
  cause: string,
  options: { skip?: number; hash?: string } = {},
): Promise<Row | null> {
  const row = (await prisma.workflowTransition.findFirst({
    where: {
      taskId,
      cause,
      ...(options.hash ? { metadata: { contains: options.hash } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(options.skip ? { skip: options.skip } : {}),
    select: { cause: true, metadata: true, createdAt: true },
  })) as Row | null;
  return row?.cause === cause ? row : null;
}

const mentions = (row: Row | null, hash: string) => !!row?.metadata?.includes(hash);

/**
 * Whether the current plan must not be auto-approved because of its declaration:
 * it is a body that was sent back (or found broad after the last bounce), or the
 * task used up its bounces and this body never passed. Fails CLOSED.
 *
 * @param taskId - Task id / タスクID
 * @param content - Current plan body; no plan means no hold / 現在の計画
 * @returns True when a person must decide / 人の承認が必要なら true
 */
export async function isHeldForBreadth(
  taskId: number,
  content: string | null | undefined,
): Promise<boolean> {
  if (!content) return false;
  const hash = hashPlan(content);
  try {
    const latest = await findByCause(taskId, PLAN_BREADTH_FAILED_CAUSE);
    // A failed count leaves an `exhausted` record without two bounce records.
    const exhausted = await findByCause(taskId, PLAN_BREADTH_EXHAUSTED_CAUSE, { hash });
    if (mentions(exhausted, hash)) return true;
    if (!latest) return false;
    if (mentions(latest, hash)) return true;
    const older = await findByCause(taskId, PLAN_BREADTH_FAILED_CAUSE, { skip: 1 });
    if (!older) return false;
    if (mentions(older, hash)) return true;
    return !mentions(await findByCause(taskId, PLAN_BREADTH_PASSED_CAUSE, { hash }), hash);
  } catch (err) {
    log.warn({ err, taskId }, '[plan-breadth] hold lookup failed — holding auto-approval');
    return true;
  }
}

/**
 * One line per offending pattern plus how to fix it.
 *
 * @param violations - Offending patterns / 超過した宣言
 * @param language - Output language / 出力言語
 * @returns Reason lines / 理由の行
 */
export function describeViolations(violations: BroadPattern[], language: 'ja' | 'en'): string[] {
  const ja = language === 'ja';
  return [
    ...violations.map((v) =>
      ja
        ? `宣言 \`${v.pattern}\` は今あるファイルを ${v.count} 件覆います（上限 ${MAX_FILES_PER_PATTERN} 件）。`
        : `Declared \`${v.pattern}\` covers ${v.count} existing files (limit ${MAX_FILES_PER_PATTERN}).`,
    ),
    ja
      ? 'これは批評ではなく宣言の広さの検査です。json:plan-declaration の files には、実際に追加・変更するファイルを1つずつ書いてください。'
      : 'This is the declaration-breadth check, not a critic. List each file you will actually add or modify in json:plan-declaration files.',
  ];
}

/**
 * The reason of the last bounce, for the next planner. Empty when there was no
 * bounce, a plan was approved since, or the lookup failed.
 *
 * @param taskId - Task id / タスクID
 * @param language - Output language / 出力言語
 * @returns Context section or '' / コンテキストの節
 */
export async function buildPlanBreadthContext(
  taskId: number,
  language: 'ja' | 'en',
): Promise<string> {
  try {
    const failed = await findByCause(taskId, PLAN_BREADTH_FAILED_CAUSE);
    if (!failed) return '';
    const approved = (await prisma.workflowTransition.findFirst({
      where: { taskId, toStatus: 'plan_approved' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { toStatus: true, createdAt: true },
    })) as Row | null;
    if (
      approved?.toStatus === 'plan_approved' &&
      approved.createdAt &&
      failed.createdAt &&
      approved.createdAt > failed.createdAt
    ) {
      return '';
    }
    const meta = JSON.parse(failed.metadata ?? '{}') as { violations?: BroadPattern[] };
    if (!meta.violations?.length) return '';
    const heading =
      language === 'ja'
        ? '## 前回の計画は「変えるファイル」の宣言が広すぎて差し戻されました'
        : '## The previous plan was sent back: its file declaration was too broad';
    return [heading, ...describeViolations(meta.violations, language).map((l) => `- ${l}`)].join(
      '\n',
    );
  } catch (err) {
    log.warn({ err, taskId }, '[plan-breadth] could not build the planner context');
    return '';
  }
}
