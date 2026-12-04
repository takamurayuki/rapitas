/**
 * verify-round-context
 *
 * The verifier's round section (task 1583): on round 1 list every scenario
 * and report all unmet ones at once; on later rounds narrow to the previous
 * unmet scenarios and the files changed since, and mark new findings on
 * unchanged code as late. When the file hashes cannot be read (now or last
 * round), the scope is not narrowed (F4). Also hands over the implementer's
 * latest self-check record every round. Split out of verify-round-io.ts;
 * imports its deps and types, never the other way round.
 */
import { createLogger } from '../../../config/logger';
import {
  buildScenarioRows,
  renderScenarioTable,
  renderVerifierCriteria,
} from '../../agents/verification/review-criteria';
import { changedSince, criteriaHash } from './verify-round';
import { defaultVerifyRoundDeps, type VerifyRoundDeps } from './verify-round-io';
import type { HandoffDecision, SelfCheckRecord } from '../self-check/self-check-handoff';

const log = createLogger('workflow:verify-round');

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
      // NOTE: Task 1583 F4 — unknown (now or last round) is never narrowed to "no files".
      const now = await deps
        .changedFileHashes(taskId)
        .catch((): Record<string, string> | null => null);
      const changed = now && last.fileHashes ? changedSince(last.fileHashes, now) : null;
      const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '- なし');
      const changedList =
        changed === null
          ? ja
            ? '- 取得できなかった。範囲を絞らず、すべての場面を確かめ直す'
            : '- could not be read; do not narrow the scope — re-check every scenario'
          : list(changed);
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
          changedList,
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
