/**
 * Phase Critic Gate Context
 *
 * Reads what surrounds a critique: the grounding handed to the lenses and the
 * feedback handed back to the regenerating role. Not responsible for deciding
 * whether to bounce (phase-critic-gate.ts).
 */
import { prisma } from '../../../config/database';
import { parseSpecArray } from '../../../utils/common/spec-array';
import { resolveAcceptanceCriteria } from '../../agents/verification/acceptance-self-check';
import { readReportBody } from '../report-deliverable/report-body';
import type { CriticContext } from './phase-critic.input';
import type { CriticPhase } from './phase-critic-types';

/**
 * Collect best-effort grounding for the critic: the task's title/description,
 * its acceptance criteria (task 911 — previously never sent, so the gate had
 * no way to see requirements the artifact failed to address), its constraints
 * (task 2278 — a waiver grounded in a constraint looked unverified), the prior-phase
 * document (research.md when critiquing a plan), the saved report body (plan
 * only, task 1868), and the reasons of this phase's previous critic rejection. Every lookup fails open — a DB hiccup
 * degrades to the old artifact-only critique instead of blocking.
 *
 * @param taskId - Task being critiqued. / 対象タスク
 * @param phase - 'research' | 'plan'. / フェーズ
 * @returns Context, or undefined when nothing could be gathered. / 収集結果
 */
export async function gatherCriticContext(
  taskId: number,
  phase: CriticPhase,
): Promise<CriticContext | undefined> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { title: true, description: true, acceptanceCriteria: true, constraints: true },
    });
    if (!task) return { unavailable: true };
    const taskBrief = task ? `${task.title}\n\n${task.description ?? ''}`.trim() : undefined;
    const acceptanceCriteria = task
      ? resolveAcceptanceCriteria({
          acceptanceCriteria: task.acceptanceCriteria,
          description: task.description,
        })
      : [];
    const constraints = parseSpecArray(task.constraints)
      .map((c) => c.trim())
      .filter(Boolean);

    let referenceArtifact: string | undefined;
    if (phase === 'plan') {
      const research = await prisma.workflowFile.findFirst({
        where: { taskId, fileType: 'research' },
        select: { content: true },
      });
      referenceArtifact = research?.content || undefined;
    }
    const reportBody = phase === 'plan' ? ((await readReportBody(taskId)) ?? undefined) : undefined;

    let priorReasons: string[] | undefined;
    const last = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: `${phase}_critic_failed` },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    if (last?.metadata) {
      try {
        const meta = JSON.parse(last.metadata) as { reasons?: unknown };
        if (Array.isArray(meta.reasons)) {
          priorReasons = meta.reasons.filter((r): r is string => typeof r === 'string');
        }
      } catch {
        // Malformed metadata — critique proceeds without the convergence rule.
      }
    }

    if (
      !taskBrief &&
      !referenceArtifact &&
      !reportBody &&
      !priorReasons?.length &&
      acceptanceCriteria.length === 0 &&
      constraints.length === 0
    )
      return undefined;
    return {
      taskBrief,
      referenceArtifact,
      reportBody,
      priorReasons,
      acceptanceCriteria: acceptanceCriteria.length > 0 ? acceptanceCriteria : undefined,
      constraints: constraints.length > 0 ? constraints : undefined,
    };
  } catch {
    return { unavailable: true }; // Preserve missing grounding as incomplete evidence.
  }
}

/**
 * Build the "address these critic issues" feedback section for the regenerating
 * researcher/planner. Empty string when there is no prior critic failure.
 *
 * @param taskId - Task being regenerated. / 対象タスク
 * @param phase - 'research' | 'plan'. / フェーズ
 * @param language - Output language. / 出力言語
 * @returns Markdown feedback section, or ''. / 批評フィードバックの節
 */
export async function buildCriticFeedback(
  taskId: number,
  phase: CriticPhase,
  language: 'ja' | 'en' = 'ja',
): Promise<string> {
  try {
    const last = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: `${phase}_critic_failed` },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    if (!last?.metadata) return '';
    let reasons: string[] = [];
    try {
      const meta = JSON.parse(last.metadata) as { reasons?: unknown };
      if (Array.isArray(meta.reasons)) {
        reasons = meta.reasons.filter((r): r is string => typeof r === 'string');
      }
    } catch {
      return '';
    }
    if (reasons.length === 0) return '';
    const header =
      language === 'en'
        ? '# Critic feedback to address (previous attempt was rejected)'
        : '# 批評ゲートの指摘（前回は不合格 — 必ず対応すること）';
    return `${header}\n\n${reasons.map((r) => `- ${r}`).join('\n')}`;
  } catch {
    return '';
  }
}

const EXHAUSTED_MAX_REASONS = 12; // matches the 12-reason cap the critic itself stores
const EXHAUSTED_MAX_REASON_CHARS = 400;
const PHASE_ROLE: Record<CriticPhase, string> = { research: 'researcher', plan: 'planner' };

/**
 * Build the "unresolved critic issues" section from the latest `<phase>_critic_exhausted`
 * transition. The gate lets the artifact through once the retry budget is spent, so these
 * reasons would otherwise be dropped; a separate heading keeps them apart from the
 * "must address" feedback of buildCriticFeedback (whose behaviour is unchanged).
 * Empty when there is no exhausted row, its reasons are empty or malformed, the phase was
 * re-completed after it (stale), or the lookup fails.
 *
 * @param taskId - Task being regenerated. / 対象タスク
 * @param phase - Phase whose critic was exhausted. / 批評が上限に達したフェーズ
 * @param language - Output language. / 出力言語
 * @returns Markdown section, or ''. / 未解決指摘の節
 */
export async function buildCriticExhaustedFeedback(
  taskId: number,
  phase: CriticPhase,
  language: 'ja' | 'en' = 'ja',
): Promise<string> {
  try {
    const last = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: `${phase}_critic_exhausted` },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true, createdAt: true },
    });
    if (!last?.metadata) return '';
    const redone = await prisma.workflowTransition.findFirst({
      where: {
        taskId,
        cause: `phase_completed:${PHASE_ROLE[phase]}`,
        createdAt: { gt: last.createdAt },
      },
      select: { id: true },
    });
    if (redone) return '';
    let reasons: string[] = [];
    try {
      const meta = JSON.parse(last.metadata) as { reasons?: unknown };
      if (Array.isArray(meta.reasons)) {
        reasons = meta.reasons.filter((r): r is string => typeof r === 'string');
      }
    } catch {
      return '';
    }
    reasons = reasons
      .slice(0, EXHAUSTED_MAX_REASONS)
      .map((r) => r.slice(0, EXHAUSTED_MAX_REASON_CHARS));
    if (reasons.length === 0) return '';
    const header =
      language === 'en'
        ? `# Unresolved ${phase}-stage issues (critic retry limit reached)`
        : `# ${phase === 'research' ? '調査' : '計画'}段階の未解決指摘(批評の上限到達)`;
    return `${header}\n\n${reasons.map((r) => `- ${r}`).join('\n')}`;
  } catch {
    return '';
  }
}
