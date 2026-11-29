/**
 * verify-round-io
 *
 * The I/O side of verifier rounds (task 1583). `recordVerifyRound` runs on
 * every verify.md save and appends a `verify_round_recorded` TimelineEvent:
 * the round number, the scenario verdicts, per-file content hashes and the
 * late-finding count. `buildVerifyRoundContext` tells the verifier what to do
 * this round: list every scenario on round 1 and report all unmet ones at
 * once; on later rounds narrow to the previous unmet scenarios and the files
 * changed since, and mark new findings on unchanged code as late. It also
 * hands over the implementer's latest self-check record every round.
 * Recording never blocks or fails a save; nothing here changes a verdict.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import {
  buildScenarioRows,
  renderScenarioTable,
  renderVerifierCriteria,
} from '../../agents/verification/review-criteria';
import {
  changedSince,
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
  fileHashes: Record<string, string>;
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
    const fileHashes = await deps.changedFileHashes(taskId).catch(() => ({}));
    const findings = classifyRoundFindings({
      round: same.length + 1,
      rows,
      priorOpenIds: new Set(same.flatMap((r) => r.openIds ?? [])),
      previousFileHashes: same[0]?.fileHashes ?? {},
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

function selfCheckSection(
  language: 'ja' | 'en',
  record: (SelfCheckRecord & { decision?: HandoffDecision }) | null,
): string {
  if (!record) return '';
  const ja = language === 'ja';
  const rows = record.rows.map(
    (r) =>
      `| ${r.id} | ${r.tests?.length ? r.tests.join(', ') : '-'} | ${r.notApplicable ?? '-'} |`,
  );
  const dismissals = record.dismissals.map((d) => `- \`${d.key}\`: ${d.reason}`);
  const notes = (record.decision?.notes ?? []).map((n) => `- \`${n.kind}\`: ${n.detail}`);
  return [
    ja ? '### 実装の担当の自己確認（最新）' : "### The implementer's latest self-check",
    ja
      ? `自己検証 runId ${record.runId} に対する記録。同じ点は確かめ直すだけでよい（テストが実在し、その場面を示すかを確かめる）。`
      : `Recorded for self-verification runId ${record.runId}. Re-check these points rather than re-deriving them.`,
    ja ? '| 場面ID | テスト | 対象外の理由 |' : '| Scenario | Tests | Not applicable because |',
    '| --- | --- | --- |',
    ...(rows.length ? rows : ['| - | - | - |']),
    ja ? '\n却下した自己レビューの指摘:' : '\nDismissed self-review findings:',
    ...(dismissals.length ? dismissals : ['- なし']),
    ...(notes.length ? [ja ? '\n注記:' : '\nNotes:', ...notes] : []),
  ].join('\n');
}

/**
 * The verifier's round section: the scenario table on round 1, the narrowed
 * scope on later rounds, the previous round's carry-over and the latest
 * self-check record. Returns '' only when there is nothing to say.
 *
 * @param taskId - Task / タスクID
 * @param language - Output language / 出力言語
 * @param deps - Collaborators / 協調オブジェクト
 * @returns Markdown section / 節
 */
export async function buildVerifyRoundContext(
  taskId: number,
  language: 'ja' | 'en',
  deps: VerifyRoundDeps = defaultVerifyRoundDeps(),
): Promise<string> {
  const previous = await deps.previousRoundSection(taskId, language).catch(() => '');
  const parts: string[] = previous ? [previous] : [];
  try {
    const criteria = await deps.readCriteria(taskId);
    const rows = buildScenarioRows(criteria);
    const ch = criteriaHash(criteria);
    const same = (await deps.loadRounds(taskId)).filter((r) => r.criteriaHash === ch);
    const ja = language === 'ja';
    const format = ja
      ? 'verify.md に `## 場面の表` の節を設け、`| 場面ID | 対象ファイル | 判定 | 根拠 |` の形で1行1場面を書く。判定は ✅（満たす）/ ❌（未達）/ ➖（対象外、理由を根拠に書く）。対象ファイルには、その場面を判定した実装のファイルを書く。'
      : 'Add a `## 場面の表` section to verify.md, one row per scenario as `| 場面ID | 対象ファイル | 判定 | 根拠 |`. Verdict is ✅ (met) / ❌ (unmet) / ➖ (not applicable, reason in 根拠). 対象ファイル names the implementation files the verdict is about.';
    if (rows.length > 0 && same.length === 0) {
      parts.push(
        [
          ja
            ? '## 場面の表（1回目: すべての場面を洗い出す）'
            : '## Scenario table (round 1: cover every scenario)',
          ja
            ? 'これはこの受入条件での1回目の検証。下の場面をすべて確かめ、未達は1回でまとめて報告する。次のラウンドでは、ここで未達にした場面と、それ以降に変わったコードだけを見る。'
            : 'This is the first verification against these criteria. Check every scenario below and report every unmet one now, together. Later rounds only look at what you leave unmet and at code changed after this round.',
          format,
          renderScenarioTable(rows),
          renderVerifierCriteria(language),
        ].join('\n\n'),
      );
    } else if (same.length > 0) {
      const last = same[0]!;
      const now = await deps.changedFileHashes(taskId).catch(() => last.fileHashes);
      const changed = changedSince(last.fileHashes ?? {}, now);
      const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '- なし');
      parts.push(
        [
          ja
            ? `## 場面の表（${same.length + 1}回目: 範囲を絞る）`
            : `## Scenario table (round ${same.length + 1}: narrowed scope)`,
          ja
            ? '確かめ直すのは (1) 前回の未達の場面 と (2) 前回から変わったファイルに関わる場面 だけ。それ以外の行は前回の判定を引き継ぎ、根拠に「前回判定を引継ぎ」と書く。lint・型・テストの実測は毎回取り直す。'
            : 'Re-check only (1) the scenarios unmet last round and (2) scenarios touching files changed since. Carry the other rows over and write 「前回判定を引継ぎ」 as their evidence. Lint, typecheck and tests are measured anew every round.',
          ja
            ? '変わっていないコードに、前回までに出ていない不足を見つけた場合も表に ❌ で書き、根拠の先頭に「遅れて見つかった指摘:」と付ける（件数を数える。合否の扱いは変わらない）。'
            : 'A new shortfall on code that did not change since last round still goes in the table as ❌, with its evidence starting 「遅れて見つかった指摘:」 (it is counted; the verdict rules do not change).',
          format,
          ja ? '### 前回の未達の場面' : '### Scenarios unmet last round',
          list(last.openIds ?? []),
          ja ? '### 前回から変わったファイル' : '### Files changed since last round',
          list(changed),
          renderScenarioTable(rows),
          renderVerifierCriteria(language),
        ].join('\n\n'),
      );
    }
    const selfCheck = selfCheckSection(
      language,
      await deps.loadSelfCheck(taskId).catch(() => null),
    );
    if (selfCheck) parts.push(selfCheck);
  } catch (err) {
    log.warn({ err, taskId }, '[verify-round] round context unavailable');
  }
  return parts.join('\n\n');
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
