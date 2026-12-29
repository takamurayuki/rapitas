/**
 * Resume Prompt Select
 *
 * Chooses the body a CLI phase sends (full, short resume, or prompt-too-long
 * handoff) and records what was sent on the AgentSession, so the next resume can
 * compare. Every doubt resolves to the full body.
 * The record is consumed before a resumed run: only a successful run writes a new
 * one, so a failed run leaves nothing to compare against.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { buildCliAgentPrompt } from '../workflow-cli-executor-prompt';
import { buildColdStartHandoffPrompt } from '../workflow-cli-executor-coldstart-prompt';
import { buildAgentsMdSection, type AgentsMdReadResult } from '../workflow-agents-md-context';
import type { PhaseResumeDecision } from '../phase-session-resume';
import type { RoleTransition } from '../workflow-types';
import { lookupContextSections, splitIntoSections, type PromptSection } from './prompt-sections';
import { buildResumeBody, hashSections, type ResumeRole } from './resume-prompt-body';

const log = createLogger('workflow:resume-prompt');

const RECORD_VERSION = 1;

/** The chosen body and how to record it once the CLI has run. */
export interface PromptSelection {
  prompt: string;
  /** Full body, present only with a short one: used wherever a new session starts. */
  freshSessionPrompt?: string;
  mode: 'full' | 'resume_short' | 'handoff';
  /** Record the sent parts. Never throws. */
  commit(result: {
    success: boolean;
    waitingForInput?: boolean;
    claudeSessionId?: string;
  }): Promise<void>;
}

/** Inputs of {@link selectExecutionPrompt}. */
export interface PromptSelectionParams {
  taskId: number;
  /** AgentSession of this run; its metadata receives the record. */
  sessionId: number;
  task: { title: string; description: string | null };
  agentType: string;
  language: 'ja' | 'en';
  systemPrompt: string;
  context: string;
  transition: RoleTransition;
  agentsMd: AgentsMdReadResult;
  workflowStatus?: string | null;
  resumeDecision: PhaseResumeDecision;
  /** Set when another agent config takes over: it holds no previous conversation. */
  forceFullPrompt?: boolean;
  /** The machine already ran the worktree setup; the body then says so. */
  worktreeReady?: boolean;
}

const noCommit = async (): Promise<void> => {};

/** Split the full body into system prompt, context parts, AGENTS.md and scaffold. */
function splitPrompt(full: string, p: PromptSelectionParams): PromptSection[] | null {
  const parts = lookupContextSections(p.context);
  if (!parts) return null;
  const agentsMd = buildAgentsMdSection(p.agentsMd, {
    isInvestigationPhase: false,
    language: p.language,
  });
  const edge = (key: string, text: string): PromptSection[] =>
    text ? [{ key, text, policy: 'on_change' }] : [];
  return splitIntoSections(full, [
    ...edge('systemPrompt', p.systemPrompt),
    ...parts,
    ...edge('agentsMd', agentsMd),
  ]);
}

/**
 * Digests recorded by the newest completed run of the session being resumed.
 * Older records are not consulted: they may predate what the conversation holds.
 */
async function readPreviousParts(
  taskId: number,
  role: ResumeRole,
  claudeSessionId: string,
): Promise<Record<string, string> | null> {
  try {
    const previous = await prisma.agentExecution.findFirst({
      where: {
        claudeSessionId,
        status: 'completed',
        session: { mode: `workflow-${role}`, config: { taskId } },
      },
      orderBy: { id: 'desc' },
      select: { session: { select: { metadata: true } } },
    });
    const metadata = previous?.session?.metadata;
    if (!metadata) return null;
    const record = JSON.parse(metadata)?.resumePrompt;
    const parts: unknown = record?.parts;
    if (record?.version !== RECORD_VERSION || !parts || typeof parts !== 'object') return null;
    return parts as Record<string, string>;
  } catch (err) {
    log.warn({ err, taskId, role }, '[resume-prompt] Previous record unreadable — sending in full');
    return null;
  }
}

/**
 * Clear every record of this task and role before the resumed conversation is
 * added to. Otherwise a failed run keeps the old digests, and content that later
 * returns to them looks unchanged although the conversation holds the newer one.
 *
 * @returns Whether this run took the record / この実行が記録を消せたか
 */
async function consumeRecords(taskId: number, role: ResumeRole): Promise<boolean> {
  try {
    const { count } = await prisma.agentSession.updateMany({
      where: {
        mode: `workflow-${role}`,
        config: { taskId },
        // NOTE: Only our records; other writers keep their own keys in metadata.
        metadata: { startsWith: '{"resumePrompt"' },
      },
      data: { metadata: null },
    });
    return count > 0;
  } catch (err) {
    log.warn({ err, taskId, role }, '[resume-prompt] Could not clear the record — sending in full');
    return false;
  }
}

/**
 * Choose the body of a CLI phase run.
 *
 * @param p - Prompt inputs and the resume decision / 本文の入力と再開判定
 * @returns The body, its full-text fallback and the recorder / 本文・全文・記録関数
 */
export async function selectExecutionPrompt(p: PromptSelectionParams): Promise<PromptSelection> {
  const { taskId, transition, language, systemPrompt, context, agentsMd, resumeDecision } = p;
  if (resumeDecision.coldStartReason === 'prompt_too_long_exhausted') {
    const prompt = buildColdStartHandoffPrompt({
      taskId,
      task: p.task,
      systemPrompt,
      transition,
      workflowStatus: p.workflowStatus,
      agentsMd,
      language,
    });
    return { prompt, mode: 'handoff', commit: noCommit };
  }

  const full = buildCliAgentPrompt({
    taskId,
    language,
    systemPrompt,
    context,
    transition,
    agentsMd,
    worktreeReady: p.worktreeReady,
  });
  const asFull: PromptSelection = { prompt: full, mode: 'full', commit: noCommit };
  const role = transition.role;
  if (p.agentType !== 'claude-code' || (role !== 'implementer' && role !== 'verifier')) {
    return asFull;
  }
  const resumeId = resumeDecision.sessionId;
  // Read before clearing, and clear even when this run ends up sending in full.
  let previous: Record<string, string> | null = null;
  if (resumeId) {
    const recorded = p.forceFullPrompt ? null : await readPreviousParts(taskId, role, resumeId);
    // Zero rows means another run took the record first: do not trust what was read.
    previous = (await consumeRecords(taskId, role)) ? recorded : null;
  }
  const sections = splitPrompt(full, p);
  if (!sections) return asFull;

  const short = previous ? buildResumeBody({ sections, previous, role, language }) : null;
  const useShort = short !== null && short.length < full.length;

  const commit: PromptSelection['commit'] = async (result) => {
    if (!result.success || result.waitingForInput || !result.claudeSessionId) return;
    // A different id means the short body may have reached a conversation without
    // the instructions; leaving no record makes the next run send everything.
    if (useShort && result.claudeSessionId !== resumeId) return;
    try {
      const resumePrompt = { version: RECORD_VERSION, parts: hashSections(sections) };
      await prisma.agentSession.updateMany({
        where: { id: p.sessionId },
        data: { metadata: JSON.stringify({ resumePrompt }) },
      });
    } catch (err) {
      log.warn({ err, taskId, role }, '[resume-prompt] Could not record the sent parts');
    }
  };

  return useShort
    ? { prompt: short, freshSessionPrompt: full, mode: 'resume_short', commit }
    : { prompt: full, mode: 'full', commit };
}
