/**
 * description-record
 *
 * Builds the transition row written together with a description update. The
 * caller nests it in the same `task.update`, so neither exists without the other.
 */
import { listDescriptionSections, hashText } from './description-sections';
import { DESCRIPTION_RECORD_STATUS, TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision-causes';

/** Which path changed the description. */
export type DescriptionRecordSource = 'task_update' | 'intake_answer';

/** Input to {@link buildDescriptionRecord}. */
export interface DescriptionRecordInput {
  before: string | null | undefined;
  after: string | null | undefined;
  source: DescriptionRecordSource;
  workspaceId: number | null | undefined;
}

/**
 * The `workflowTransitions.create` payload for one description change.
 *
 * @param input - Description before and after. / 更新前後の説明
 * @returns The row, or null when the value did not change. / 記録、変化なしは null
 */
export function buildDescriptionRecord(input: DescriptionRecordInput) {
  const before = input.before ?? '';
  const after = input.after ?? '';
  if (before === after) return null;

  const previous = new Map<string, number>();
  for (const s of listDescriptionSections(before)) {
    const key = `${s.kind}:${s.hash}`;
    previous.set(key, (previous.get(key) ?? 0) + 1);
  }
  const sections = listDescriptionSections(after);
  // A section is new when this update raised how often it occurs.
  const added = new Map<string, { kind: string; hash: string }>();
  for (const s of sections) {
    const key = `${s.kind}:${s.hash}`;
    const left = previous.get(key) ?? 0;
    if (left > 0) previous.set(key, left - 1);
    else added.set(key, { kind: s.kind, hash: s.hash });
  }

  return {
    fromStatus: null,
    toStatus: DESCRIPTION_RECORD_STATUS,
    // NOTE: Not 'user' — status-transition reads the latest user row as stop intent.
    actor: 'system',
    cause: TASK_DESCRIPTION_UPDATED_CAUSE,
    // NOTE: Set explicitly; a nested create may not get the workspace filled in.
    workspaceId: input.workspaceId ?? null,
    metadata: JSON.stringify({
      descriptionHash: hashText(after),
      source: input.source,
      sections: sections.map((s) => ({
        kind: s.kind,
        hash: s.hash,
        excerpt: s.text.slice(0, 500),
      })),
      added: [...added.values()],
    }),
  };
}
