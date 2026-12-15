/**
 * plan-decision-judge-fixtures
 *
 * The two production false positives of 2026-12-08 (tasks 1799 and 1857) as
 * judge inputs: decision text, recorded reason, plan quote and the note the
 * judge is expected to give. Test support only.
 */

/** One decision/plan pair that must not stop auto-approval. */
export interface NoteFixture {
  taskId: number;
  decision: string;
  /** Null when no reason was recorded; never invented. */
  reason: string | null;
  planQuote: string;
  noteKind: 'kept_existing' | 'narrowed';
}

export const NOTE_FIXTURES: NoteFixture[] = [
  {
    taskId: 1799,
    decision: '現行どおり文書のみと差分0件の競合解消だけを例外にする',
    reason: null,
    planQuote:
      '現行コードには文書のみの例外のほかに、変更0件の例外（`verify-claim.no-change.ts`、task 1781）もあります。本計画はどちらも増減しません。',
    noteKind: 'kept_existing',
  },
  {
    taskId: 1857,
    decision:
      '質問に入る前の段階（awaiting_question への遷移元）が実装・検証のものを対象にし、遷移がなければ現在の段階で判定',
    reason: '作業ツリーに変更を残したタスクを守る',
    planQuote: '現在の `workflowStatus` が `null` と `draft` のどちらでもない候補です',
    noteKind: 'narrowed',
  },
];

/**
 * Description carrying the fixture's decision, with its reason when recorded.
 *
 * @param fixture - Fixture to render. / 対象の実例
 * @returns Task description. / タスクの説明
 */
export function fixtureDescription(fixture: NoteFixture): string {
  const reason = fixture.reason ? `\n理由: ${fixture.reason}` : '';
  return `## 決定事項\n- ${fixture.decision}${reason}`;
}

/**
 * Judge reply that lists the fixture as a note only.
 *
 * @param fixture - Fixture to answer. / 対象の実例
 * @returns Raw model reply. / モデル応答
 */
export function fixtureNoteReply(fixture: NoteFixture): string {
  return JSON.stringify({
    conflicts: [],
    notes: [
      {
        decisionId: 'D1',
        decisionQuote: fixture.decision,
        planQuote: fixture.planQuote,
        kind: fixture.noteKind,
        reason: '対象を絞るか既存を残すだけ',
      },
    ],
  });
}
