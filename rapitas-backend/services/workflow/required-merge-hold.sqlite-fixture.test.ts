/**
 * required-merge-hold.sqlite-fixture test
 *
 * Pins the connection setup of the shared SQLite fixture: one connection, so a
 * lock wait never blocks a query engine thread on a few-core runner.
 */
import { expect, test } from 'bun:test';
import { db } from './required-merge-hold.sqlite-fixture';

test('接続は1本: 更新中のトランザクションの外の問い合わせは、終了まで待つ', async () => {
  let outer: Promise<unknown> = Promise.resolve();
  let settled = false;
  await db.$transaction(async (tx) => {
    await tx.task.count();
    // Prisma のクエリは then で始まる。
    outer = db.task.count().then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
  });
  await outer;
  expect(settled).toBe(true);
});
