/**
 * verify-round-io
 *
 * The I/O side of verifier rounds (task 1583). `recordVerifyRound` runs on
 * every verify.md save and appends a `verify_round_recorded` TimelineEvent:
 * the round number, the scenario verdicts, per-file content hashes and the
 * late-finding count. The verifier's round context lives in
 * verify-round-context.ts (split for the 300-line limit). Recording never
 * blocks or fails a save; nothing here changes a verdict.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import {
  classifyRoundFindings,
  contentHash,
  countByClass,
  criteriaHash,
  parseScenarioTable,
  type ClassifiedFinding,
  type RoundFindingClass,
} from './verify-round';
import type { HandoffDecision, SelfCheckRecord } from '../self-check/self-check-handoff';

const log = createLogger('workflow:verify-round');
// NOTE: Loaded lazily — several suites stub memory/timeline with appendEvent only,
// and a static named import of queryEvents would fail to link there.
const timeline = () => import('../../memory/timeline');

/** One stored round. */
export interface VerifyRoundRecord {
  round: number;
  criteriaHash: string;
  contentHash: string;
  openIds: string[];
  /** null = the hashes could not be read (task 1583 F4). */
  fileHashes: Record<string, string> | null;
  findings: ClassifiedFinding[];
  counts: Record<RoundFindingClass, number>;
  lateCount: number;
  scenarioTableMissing: boolean;
}

/** Collaborators; the defaults hit the DB and git, tests swap them. */
export interface VerifyRoundDeps {
  readCriteria(taskId: number): Promise<string[]>;
  /** path → content hash (`deleted` for a removed file) of the branch's changed files. */
  changedFileHashes(taskId: number): Promise<Record<string, string>>;
  /** Stored rounds, newest first. */
  loadRounds(taskId: number): Promise<VerifyRoundRecord[]>;
  appendRound(taskId: number, record: VerifyRoundRecord): Promise<void>;
  previousRoundSection(taskId: number, language: 'ja' | 'en'): Promise<string>;
  loadSelfCheck(taskId: number): Promise<(SelfCheckRecord & { decision?: HandoffDecision }) | null>;
}

const correlationId = (taskId: number) => `verify-round-${taskId}`;

/** Production collaborators. */
export function defaultVerifyRoundDeps(): VerifyRoundDeps {
  return {
    readCriteria: async (taskId) => {
      const row = await prisma.task.findUnique({
        where: { id: taskId },
        select: { acceptanceCriteria: true, description: true },
      });
      const { resolveAcceptanceCriteria } =
        await import('../../agents/verification/acceptance-self-check');
      return resolveAcceptanceCriteria(
        (row ?? {}) as Parameters<typeof resolveAcceptanceCriteria>[0],
      );
    },
    changedFileHashes: async (taskId) => {
      const session = await prisma.agentSession.findFirst({
        where: { config: { taskId }, worktreePath: { not: null } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { worktreePath: true },
      });
      const wt = session?.worktreePath;
      if (!wt) return {};
      const { resolvePreferredBaseBranch } = await import('../../task/task-resolver');
      const { getDiff } =
        await import('../../agents/orchestrator/git-operations/core/diff-structured');
      const { runGitCommand } = await import('../../github/git-exec');
      const records = await getDiff(
        wt,
        undefined,
        (await resolvePreferredBaseBranch(taskId)) ?? undefined,
      );
      const out: Record<string, string> = {};
      for (const r of records.slice(0, 300)) {
        out[r.filename] =
          r.status === 'removed' || r.status === 'deleted'
            ? 'deleted'
            : (await runGitCommand(['hash-object', '--', r.filename], wt, {
                timeoutMs: 5_000,
                skipLog: true,
              })
                .then((s) => s.trim())
                .catch(() => 'unreadable')) || 'unreadable';
      }
      return out;
    },
    loadRounds: async (taskId) =>
      (
        await (
          await timeline()
        ).queryEvents({
          eventType: 'verify_round_recorded',
          correlationId: correlationId(taskId),
          limit: 50,
        })
      ).events.map((e) => e.payload as VerifyRoundRecord),
    appendRound: async (taskId, record) => {
      await (
        await timeline()
      ).appendEvent({
        eventType: 'verify_round_recorded',
        actorType: 'system',
        correlationId: correlationId(taskId),
        payload: { taskId, ...record, recordedAt: new Date().toISOString() },
      });
    },
    previousRoundSection: async (taskId, language) =>
      (await import('../verify-previous-round')).buildPreviousRoundSection(taskId, language),
    loadSelfCheck: async (taskId) =>
      (await import('../self-check/self-check-record')).loadSelfCheckRecord(taskId),
  };
}

/**
 * Record one verify.md save as a round. Never throws; a re-send of the same
 * body is not recorded twice.
 *
 * @param taskId - Task / タスクID
 * @param content - The saved verify.md / 保存した検証結果
 * @param deps - Collaborators / 協調オブジェクト
 * @returns The stored record, or null when skipped or failed / 記録（省略・失敗時は null）
 */
export async function recordVerifyRound(
  taskId: number,
  content: string,
  deps: VerifyRoundDeps = defaultVerifyRoundDeps(),
): Promise<VerifyRoundRecord | null> {
  try {
    const hash = contentHash(content);
    const rounds = await deps.loadRounds(taskId);
    if (rounds[0]?.contentHash === hash) return null;
    const ch = criteriaHash(await deps.readCriteria(taskId));
    const same = rounds.filter((r) => r.criteriaHash === ch);
    const parsed = parseScenarioTable(content);
    const rows = parsed ?? [];
    // NOTE: Task 1583 F4 — unreadable is recorded as unknown, never as "no files".
    const fileHashes = await deps
      .changedFileHashes(taskId)
      .catch((): Record<string, string> | null => null);
    const findings = classifyRoundFindings({
      round: same.length + 1,
      rows,
      priorOpenIds: new Set(same.flatMap((r) => r.openIds ?? [])),
      previousFileHashes: same.length ? (same[0]!.fileHashes ?? null) : {},
      fileHashes,
    });
    const counts = countByClass(findings);
    const record: VerifyRoundRecord = {
      round: same.length + 1,
      criteriaHash: ch,
      contentHash: hash,
      openIds: rows.filter((r) => r.verdict === 'fail').map((r) => r.id),
      fileHashes,
      findings,
      counts,
      lateCount: counts.late,
      scenarioTableMissing: parsed === null,
    };
    await deps.appendRound(taskId, record);
    return record;
  } catch (err) {
    log.warn({ err, taskId }, '[verify-round] round could not be recorded — save goes on');
    return null;
  }
}

/**
 * Record a round without awaiting it — the verify.md save must never wait on
 * or fail because of this bookkeeping.
 *
 * @param taskId - Task / タスクID
 * @param content - The saved verify.md / 保存した検証結果
 */
export function recordVerifyRoundInBackground(taskId: number, content: string): void {
  void recordVerifyRound(taskId, content).catch(() => {});
}
