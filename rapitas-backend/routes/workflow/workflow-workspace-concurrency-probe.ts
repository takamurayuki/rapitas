/**
 * WorkflowWorkspaceConcurrencyProbe
 *
 * Creates transitions concurrently on several real SQLite connections and writes
 * the owners it got as JSON to argv[2]. Judges nothing — the expectations live in
 * workflow-workspace-inherit.test.ts, which spawns this.
 *
 * A subprocess on purpose: a waiting SQLite writer blocks one of Prisma's engine
 * threads, so with few threads overlapping transactions end in P1008 with or
 * without the extension. The thread count is only read at engine start, and the
 * spawner fixes it.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const outPath = process.argv[2]!;
const dbPath = join(dirname(outPath), 'concurrency.db');
const schema = new Database(dbPath);
// The init SQL references tables before creating them.
schema.exec('PRAGMA foreign_keys = OFF;');
schema.exec('PRAGMA journal_mode = WAL;');
schema.exec(SQLITE_INIT_SQL);
schema.close();
// Six connections on every runner, so five transactions never queue for one.
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}?connection_limit=6`;

const { prisma } = await import('../../config/database');

const OWNERS = [1, 2, 3, 4, 5];
for (const id of OWNERS) {
  await prisma.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}

const seedTask = async (workspaceId: number) =>
  (await prisma.task.create({ data: { title: 't', workspaceId } })).id;

async function seedTasks(): Promise<number[]> {
  const ids: number[] = [];
  for (const owner of OWNERS) ids.push(await seedTask(owner));
  return ids;
}

const transition = (taskId: number) => ({
  taskId,
  fromStatus: 'draft',
  toStatus: 'draft',
  actor: 'system',
  cause: 'probe',
});

// 1. Different tasks, created at the same time outside any transaction.
const separate = await Promise.all(
  (await seedTasks()).map((taskId) =>
    prisma.workflowTransition.create({ data: transition(taskId) }),
  ),
);

// 2. A create while another connection holds an open write transaction.
const [held, outside] = [await seedTask(2), await seedTask(3)];
const locked = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const holder = prisma.$transaction(async (tx) => {
  await tx.task.update({ where: { id: held }, data: { title: 'held' } });
  locked.resolve();
  await release.promise;
  return tx.workflowTransition.create({ data: transition(held) });
});
await locked.promise;
let settled = false;
const other = prisma.workflowTransition.create({ data: transition(outside) }).then((row) => {
  settled = true;
  return row;
});
await Bun.sleep(300);
const settledWhileLocked = settled;
release.resolve();
const besideOpen = await Promise.all([holder, other]);

// 3. Five interactive transactions asking for a connection at the same time.
const transactions = await Promise.all(
  (await seedTasks()).map((taskId) =>
    prisma.$transaction(async (tx) => {
      await tx.task.update({ where: { id: taskId }, data: { title: 'touched' } });
      return tx.workflowTransition.create({ data: transition(taskId) });
    }),
  ),
);

await prisma.$disconnect();
const owners = (rows: Array<{ workspaceId: number | null }>) => rows.map((r) => r.workspaceId);
writeFileSync(
  outPath,
  JSON.stringify({
    separate: owners(separate),
    besideOpen: owners(besideOpen),
    settledWhileLocked,
    transactions: owners(transactions),
  }),
);
