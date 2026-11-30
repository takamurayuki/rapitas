/**
 * outcome-fixture (test support)
 *
 * Shared builder for the outcome-reconsolidation tests: an in-memory DB with
 * helpers to add entries, tasks, worker usage rows, ラピ recall events and
 * bounce transitions, and to run the stage with a far deadline.
 */
import { createFakeSleepDb } from './fake-sleep-db.test-support';
import { runOutcomeReconsolidation } from './outcome-reconsolidation';

export const NOW = new Date('2026-11-30T01:00:00Z');
export const at = (iso: string) => new Date(iso);
// Deadlines are wall-clock (Date.now), independent of the reference time.
const FAR = Date.now() + 600_000;

/** Build a fresh fixture. */
export function setup() {
  const fake = createFakeSleepDb(NOW);
  const t = fake.tables;
  const entry = (id: number, extra: Record<string, unknown> = {}) =>
    t.knowledgeEntry.insert({
      id,
      sourceType: 'agent_execution',
      title: `K${id}`,
      content: `body ${id}`,
      confidence: 0.8,
      decayScore: 0.9,
      ...extra,
    });
  const task = (id: number, status = 'in_progress', completedAt: Date | null = null) =>
    t.task.insert({ id, status, completedAt });
  const workerUse = (
    taskId: number,
    entryId: number,
    used = true,
    createdAt = at('2026-11-29T10:00:00Z'),
  ) =>
    t.activityLog.insert({
      taskId,
      action: 'knowledge_entry_usage',
      metadata: JSON.stringify({ entryId, used }),
      createdAt,
    });
  const rapiUse = (
    taskId: number,
    entryId: number,
    createdAt: Date,
    role = 'adopted',
    asOf: string | null = null,
  ) =>
    t.timelineEvent.insert({
      eventType: 'memory_recall_attempt',
      createdAt,
      payload: JSON.stringify({
        source: 'rapi',
        taskId,
        asOf,
        items: [{ ref: `K-${entryId}`, role, relevance: 0.7 }],
      }),
    });
  const bounce = (
    taskId: number,
    createdAt: Date,
    reason = 'テストが失敗した',
    cause = 'verify_repair',
  ) =>
    t.workflowTransition.insert({
      taskId,
      cause,
      toStatus: 'in_progress',
      createdAt,
      metadata: JSON.stringify({ reason }),
    });
  const run = (maxUnits = 500) =>
    runOutcomeReconsolidation({
      db: fake.db,
      runTx: fake.runTx,
      now: NOW,
      deadline: FAR,
      maxUnits,
      windowDays: 14,
    });
  const conf = (id: number) => t.knowledgeEntry.rows.find((r) => r.id === id)?.confidence as number;
  const rows = (id: number) => t.knowledgeReconsolidation.rows.filter((r) => r.entryId === id);
  return { fake, t, entry, task, workerUse, rapiUse, bounce, run, conf, rows };
}
