/**
 * sleep-db
 *
 * The narrow structural DB shape the knowledge-sleep stages take, so tests can
 * inject an in-memory stand-in and production passes the shared client.
 * Not responsible for any query.
 */
import type { prisma } from '../../../config/database';

/** Models a stage reads or writes outside a transaction. */
export type SleepDb = Pick<
  typeof prisma,
  | 'knowledgeEntry'
  | 'knowledgeReconsolidation'
  | 'knowledgeContradiction'
  | 'activityLog'
  | 'timelineEvent'
  | 'task'
  | 'workflowTransition'
  | 'taskDeliverableCompletion'
  | 'theme'
>;

/**
 * Models used inside one transaction. Kept without `$transaction`: an
 * interactive-transaction client does not have it, so a self-referencing
 * shape would make the real client unassignable.
 */
export type SleepTx = Pick<typeof prisma, 'knowledgeEntry' | 'knowledgeReconsolidation'>;

/** Runs `fn` atomically; a throw inside rolls every write back. */
export type RunSleepTx = <T>(fn: (tx: SleepTx) => Promise<T>) => Promise<T>;

/**
 * Resolve the shared client and its transaction runner lazily, so importing a
 * stage never opens the database.
 *
 * @returns Production DB and transaction runner. / 本番の DB とトランザクション実行
 */
export async function resolveSleepDb(): Promise<{ db: SleepDb; runTx: RunSleepTx }> {
  const { prisma: client } = await import('../../../config/database');
  const runTx: RunSleepTx = (fn) => client.$transaction((tx) => fn(tx));
  return { db: client, runTx };
}
