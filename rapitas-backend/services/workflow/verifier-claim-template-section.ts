/**
 * verifier-claim-template-section
 *
 * Renders the verifier-context text that hands over the `json:verify-claim`
 * template of the server-side verification job, or says why there is none.
 * Not responsible for running the job or for judging the claim.
 */

/** Why no template exists when no job record is even looked up. / ジョブを引く前に分かる理由 */
export type ClaimTemplateGap =
  | { kind: 'job-unavailable' }
  | { kind: 'refused'; detail: string }
  | { kind: 'no-worktree' }
  | { kind: 'measurement-failed' }
  | { kind: 'template-null'; detail: string }
  | { kind: 'job-not-found'; runId: string }
  | { kind: 'lookup-failed'; detail: string };

function describeGap(gap: ClaimTemplateGap, ja: boolean): string {
  switch (gap.kind) {
    case 'job-unavailable':
      return ja
        ? '自己検証ジョブを起動または実行できなかった（直接の測定には引用できる runId が無い）'
        : 'the self-verification job could not be started or run (a direct measurement has no runId to cite)';
    case 'refused':
      return ja
        ? `自己検証ジョブが拒否された: ${gap.detail}`
        : `the self-verification job was refused: ${gap.detail}`;
    case 'no-worktree':
      return ja
        ? '作業ツリー（worktree）が無いため実測していない'
        : 'nothing was measured because there is no worktree';
    case 'measurement-failed':
      return ja ? 'worktree の実測に失敗した' : 'measuring the worktree failed';
    case 'template-null':
      return `claimTemplateReason=${gap.detail}`;
    case 'job-not-found':
      return ja
        ? `ジョブ ${gap.runId} の記録が見つからない`
        : `no record was found for job ${gap.runId}`;
    case 'lookup-failed':
      return ja
        ? `ジョブの参照に失敗した: ${gap.detail}`
        : `looking up the job failed: ${gap.detail}`;
  }
}

/**
 * The section for a context that has no template.
 *
 * @param language - Output language / 出力言語
 * @param gap - Why there is no template / 作れない理由
 * @returns Markdown section / 指示セクション
 */
export function claimTemplateGapSection(language: 'ja' | 'en', gap: ClaimTemplateGap): string {
  if (language === 'ja') {
    return (
      `## verify.md の申告ひな形は作れませんでした\n\n理由: ${describeGap(gap, true)}\n\n` +
      '自己検証を実行できる場合は、最後の GET 応答の `claimTemplate` を `# 検証レポート` の見出しの後に貼ってください。実行できない場合は、値を推測して申告を作らないでください。'
    );
  }
  return (
    `## No claim template could be built\n\nReason: ${describeGap(gap, false)}\n\n` +
    'If you can run self-verification, paste the `claimTemplate` of your last GET response after the `# Verification Report` heading. If you cannot, do not invent a claim from guessed values.'
  );
}

function templateSection(language: 'ja' | 'en', template: string): string {
  // NOTE: text before the report heading is sliced off (report-extract.ts), and a
  // template older than a later commit is rejected as sha-mismatch.
  const guide =
    language === 'ja'
      ? '## verify.md の申告ひな形（json:verify-claim）\n\nサーバー側で実行した自己検証ジョブの実測を埋めたひな形です。`# 検証レポート` の見出しの後に貼り（見出しより前は切り落とされます）、`overall` と `criteria` の `status` / `evidence` だけを埋めてください。自分で自己検証を実行した場合は、最後の GET 応答の `claimTemplate` を優先してください（追加コミット後にこのひな形を貼ると sha-mismatch になります）。'
      : '## Claim template for verify.md (json:verify-claim)\n\nPrefilled from the server-side self-verification job. Paste it after the `# Verification Report` heading (anything before the heading is cut off) and fill in only `overall` and each `criteria` `status` / `evidence`. If you ran self-verification yourself, prefer the `claimTemplate` of your last GET response (this one is rejected as sha-mismatch after a further commit).';
  return `${guide}\n\n${template}`;
}

/**
 * The template section for the job that measured the worktree. Never throws:
 * a verifier context must still be built when the record cannot be read.
 *
 * @param taskId - Task of the job / タスクID
 * @param runId - Job that measured the worktree / 測定したジョブ
 * @param language - Output language / 出力言語
 * @returns The template, or the reason there is none / ひな形、または作れない理由
 */
export async function jobClaimTemplateSection(
  taskId: number,
  runId: string,
  language: 'ja' | 'en',
): Promise<string> {
  try {
    // NOTE: dynamic, so a test that replaces the store partially fails here, not at load.
    const [{ getJobByRunId }, { resolveClaimTemplate }] = await Promise.all([
      import('./verification-job-store'),
      import('./verify-claim-template'),
    ]);
    const job = await getJobByRunId(taskId, runId);
    if (!job) return claimTemplateGapSection(language, { kind: 'job-not-found', runId });
    const fields = await resolveClaimTemplate(taskId, job, getJobByRunId);
    if (fields.claimTemplate === null) {
      return claimTemplateGapSection(language, {
        kind: 'template-null',
        detail: fields.claimTemplateReason,
      });
    }
    return templateSection(language, fields.claimTemplate);
  } catch (err) {
    return claimTemplateGapSection(language, {
      kind: 'lookup-failed',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}
