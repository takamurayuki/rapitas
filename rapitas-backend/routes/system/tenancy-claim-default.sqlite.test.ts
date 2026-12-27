/**
 * tenancy-claim-default.sqlite.test
 *
 * POST /tenancy/claim marks the claiming workspace as the default when no
 * workspace carries the mark. The router takes no stand-ins. Real SQLite.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { Elysia } from 'elysia';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  child: () => logger,
};
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));

const workDir = mkdtempSync(join(tmpdir(), 'claim-default-'));
const dbPath = join(workDir, 'test.db');
const schema = new Database(dbPath);
// The init SQL references tables before creating them.
schema.exec('PRAGMA foreign_keys = OFF;');
schema.exec('PRAGMA journal_mode = WAL;');
schema.exec(SQLITE_INIT_SQL);
schema.close();

const previousUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}`;

const { prisma } = await import('../../config/database');
const { createTenancyRoutes } = await import('./tenancy.routes');

const app = new Elysia().use(createTenancyRoutes());

const user = await prisma.user.create({ data: { username: 'yuki' } });
for (const id of [1, 2]) {
  await prisma.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}
await prisma.workspaceMember.create({ data: { workspaceId: 1, userId: user.id, role: 'owner' } });

beforeEach(async () => {
  await prisma.workspace.updateMany({ data: { isDefault: false } });
});

afterAll(async () => {
  await prisma.$disconnect();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the engine's file handle a moment longer; the OS temp dir is disposable.
  }
});

async function claim() {
  const res = await app.handle(
    new Request('http://localhost/tenancy/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'yuki' }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { defaultWorkspace?: string } };
}

const marked = async () =>
  (await prisma.workspace.findMany({ where: { isDefault: true }, orderBy: { id: 'asc' } })).map(
    (w) => w.id,
  );

describe('POST /tenancy/claim and the default mark', () => {
  it('7: 印が無ければ寄せた先に付く', async () => {
    const res = await claim();
    expect(res.status).toBe(200);
    expect(res.body.defaultWorkspace).toBe('marked');
    expect(await marked()).toEqual([1]);
  });

  it('8: 既にある印は変えない', async () => {
    await prisma.workspace.update({ where: { id: 2 }, data: { isDefault: true } });
    const res = await claim();
    expect(res.body.defaultWorkspace).toBe('kept');
    expect(await marked()).toEqual([2]);
  });

  it('claim の再実行で印は増えない', async () => {
    await claim();
    const again = await claim();
    expect(again.body.defaultWorkspace).toBe('kept');
    expect(await marked()).toEqual([1]);
  });
});
