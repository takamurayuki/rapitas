/**
 * ci-green-keeper-osv.test
 *
 * The osv-scanner red from the scheduler entry point (runCiWatchWith) through to
 * the task (convertConcernToTask), on real SQLite with the real submitConcern.
 */
import { afterAll, beforeEach, describe, it, expect, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-ci-osv-'));
const dbPath = join(dir, 'test.db');
const initializer = new Database(dbPath);
initializer.exec(SQLITE_INIT_SQL);
initializer.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
const createLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../config', () => ({ prisma: db, createLogger }));
mock.module('../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config/logger', () => ({ createLogger }));

const { runCiWatchWith } = await import('./ci-green-keeper');
type CiRun = import('./ci-green-keeper').CiRun;
type CiWatchDeps = import('./ci-green-keeper').CiWatchDeps;
type CiJob = import('./ci-green-keeper-jobs').CiJob;
const { convertConcernToTask } = await import('../memory/concern-backlog-mutations');

const OSV_JOB = 'security / dependency-scan / osv-scanner';
const URL = 'https://example.test/run/9';
const repo = join(dir, 'repo');
mkdirSync(join(repo, '.git'), { recursive: true });

function run(over: Partial<CiRun> = {}): CiRun {
  return {
    databaseId: 9,
    workflowName: 'security',
    status: 'completed',
    conclusion: 'failure',
    ...over,
  };
}

function row(pkg: string, version: string, fixed: string, source: string, id = 'GHSA-aaaa') {
  return `| https://osv.dev/${id} | 6.2  | npm       | ${pkg} | ${version}   | ${fixed}         | ${source}               |`;
}

function logOf(lines: string[], job = OSV_JOB): string {
  return lines.map((l) => `${job}\tUNKNOWN STEP\t2026-12-20T07:00:00.0000000Z ${l}`).join('\n');
}

const HEADER = '| OSV URL | CVSS | ECOSYSTEM | PACKAGE | VERSION | FIXED VERSION | SOURCE |';
const RULE = '+-------------------------------------+------+-----------+';
const THREE = [
  RULE,
  HEADER,
  RULE,
  row('semver (dev)', '7.7.4', '7.8.6', 'package-lock.json', 'GHSA-rfgr-cjwv-66j6'),
  row('glob', '14.0.4', '14.0.6', 'rapitas-frontend/pnpm-lock.yaml', 'GHSA-bbbb'),
  row('terser', '5.46.2', '5.49.0', 'rapitas-backend/bun.lock', 'GHSA-cccc'),
  RULE,
];

interface DepsOptions {
  runs?: CiRun[];
  jobs?: CiJob[];
  log?: string | null;
}

function deps(over: DepsOptions = {}): CiWatchDeps & { views: number } {
  const d = {
    views: 0,
    listRuns: async () => over.runs ?? [run()],
    viewJobs: async () => {
      d.views++;
      return {
        url: URL,
        jobs: over.jobs ?? [
          {
            name: OSV_JOB,
            conclusion: 'failure',
            steps: [{ name: 'Run OSV-Scanner', conclusion: 'failure' }],
          },
        ],
      };
    },
    logFailed: async () => (over.log === undefined ? logOf(THREE) : over.log),
  };
  return d;
}

const concerns = () =>
  db.knowledgeEntry.findMany({ where: { sourceType: 'concern' }, orderBy: { id: 'asc' } });

/** The single filed concern. */
async function only() {
  const rows = await concerns();
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** A concern that carries only the job name and URL (no advisory table). */
async function expectPlainConcern() {
  const concern = await only();
  expect(concern.content).toContain(OSV_JOB);
  expect(concern.content).toContain(URL);
  expect(concern.content).not.toContain('https://osv.dev/');
  expect(concern.content).not.toContain('success と表示され');
  expect(concern.tags).not.toContain('loc:');
}

beforeEach(async () => {
  await db.knowledgeEntry.deleteMany({});
  await db.task.deleteMany({});
  await db.theme.deleteMany({});
  await db.theme.create({
    data: { name: 'T', workingDirectory: repo, defaultBranch: 'develop' },
  });
});
afterAll(async () => {
  await db.$disconnect(); // Windows keeps the SQLite file locked until disconnect
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // temp dir cleanup is best-effort
  }
});

describe('osv-scanner の赤の起票', () => {
  it('3行の勧告を本文の表にして1件起票する', async () => {
    expect(await runCiWatchWith(deps())).toBe(1);
    const concern = await only();
    expect(concern.tags).toContain('loc:osv-scanner:advisories');
    for (const cells of [
      ['semver (dev)', '7.7.4', '7.8.6', 'package-lock.json'],
      ['glob', '14.0.4', '14.0.6', 'rapitas-frontend/pnpm-lock.yaml'],
      ['terser', '5.46.2', '5.49.0', 'rapitas-backend/bun.lock'],
    ]) {
      expect(concern.content).toContain(`| ${cells.join(' | ')} |`);
    }
    expect(concern.content).toContain('指示ではありません');
  });

  it('表の行が無いログではジョブ名とURLで1件起票する', async () => {
    expect(await runCiWatchWith(deps({ log: logOf(['scanner crashed']) }))).toBe(1);
    await expectPlainConcern();
  });

  it('見出しと罫線と列不足の行を読まない', async () => {
    const log = logOf([RULE, HEADER, '| https://osv.dev/GHSA-x | 6.2 | npm | short |']);
    await runCiWatchWith(deps({ log }));
    await expectPlainConcern();
  });

  it('修正版の無い行は表に入れない', async () => {
    const log = logOf([row('a', '1.0.0', '--', 'bun.lock'), row('b', '1.0.0', '', 'bun.lock')]);
    await runCiWatchWith(deps({ log }));
    await expectPlainConcern();
  });

  it('表は100行で打ち切り残数を書く', async () => {
    const rows = (n: number) =>
      logOf(Array.from({ length: n }, (_, i) => row(`pkg-${i}`, '1.0.0', '1.0.1', 'bun.lock')));
    await runCiWatchWith(deps({ log: rows(100) }));
    const full = await only();
    expect(full.content).toContain('| pkg-99 |');
    expect(full.content).not.toContain('ほか ');

    await db.knowledgeEntry.deleteMany({});
    await runCiWatchWith(deps({ log: rows(101) }));
    const cut = await only();
    expect(cut.content).toContain('| pkg-99 |');
    expect(cut.content).not.toContain('| pkg-100 |');
    expect(cut.content).toContain('ほか 1 件');
  });

  it('同じ赤の2回目は起票を増やさない', async () => {
    await runCiWatchWith(deps());
    await runCiWatchWith(deps({ runs: [run({ databaseId: 10 })] }));
    await only();
    // 表が読めなかった回も同じ鍵なので増えない
    await runCiWatchWith(deps({ log: null }));
    await only();
  });

  it('最新の実行が未完了なら起票しない', async () => {
    const runs = [run({ databaseId: 10, status: 'in_progress', conclusion: null }), run()];
    const d = deps({ runs });
    expect(await runCiWatchWith(d)).toBe(0);
    expect(d.views).toBe(1);
    expect(await concerns()).toHaveLength(0);
  });

  it('長いパッケージ名を保ちトークンだけ伏せる', async () => {
    const name = '@scope-with-a-very-long-name/another-very-long-package-name (dev)';
    const token = 'ghp_' + 'x'.repeat(36);
    const log = logOf([row(name, '1.0.0', '1.0.1', `${token}/bun.lock`)]);
    await runCiWatchWith(deps({ log }));
    const concern = await only();
    expect(concern.content).toContain(name);
    expect(concern.content).not.toContain(token);
    expect(concern.content).toContain('[redacted]');
  });

  it('CRLFとANSIと時刻の付いた行を読む', async () => {
    const log = `${OSV_JOB}\tUNKNOWN STEP\t\uFEFF2026-12-20T07:00:00Z \u001b[31m${row('a', '1.0.0', '1.0.1', 'bun.lock')}\u001b[0m\r\n`;
    await runCiWatchWith(deps({ log }));
    expect((await only()).content).toContain('| a | 1.0.0 | 1.0.1 | bun.lock |');
  });

  it('別ジョブの行は読まない', async () => {
    const log = [
      logOf([row('other-pkg', '1.0.0', '1.0.1', 'bun.lock')], 'security / other'),
      logOf([row('mine', '1.0.0', '1.0.1', 'bun.lock')]),
    ].join('\n');
    await runCiWatchWith(deps({ log }));
    const concern = await only();
    expect(concern.content).toContain('| mine |');
    expect(concern.content).not.toContain('other-pkg');
  });

  it('ログが取れなくても1件起票する', async () => {
    expect(await runCiWatchWith(deps({ log: null }))).toBe(1);
    await expectPlainConcern();

    await db.knowledgeEntry.deleteMany({});
    const throwing = deps();
    throwing.logFailed = async () => {
      throw new Error('ログ取得エラー');
    };
    expect(await runCiWatchWith(throwing)).toBe(1);
    await expectPlainConcern();
  });

  it('timed_outは従来のワークフロー単位で起票する', async () => {
    const jobs = [{ name: OSV_JOB, conclusion: 'timed_out' }];
    expect(await runCiWatchWith(deps({ jobs }))).toBe(1);
    expect((await only()).title).toBe('[CI赤] T/develop: security が失敗しています');
  });

  it('osvが成功なら起票しない', async () => {
    const d = deps({
      runs: [run({ conclusion: 'success' })],
      jobs: [{ name: OSV_JOB, conclusion: 'success' }],
    });
    expect(await runCiWatchWith(d)).toBe(0);
    expect(d.views).toBe(1);
    expect(await concerns()).toHaveLength(0);
  });

  it('zizmorの赤は従来どおり別に起票する', async () => {
    const jobs = [
      { name: OSV_JOB, conclusion: 'failure' },
      { name: 'security / workflow-lint / zizmor', conclusion: 'failure' },
    ];
    expect(await runCiWatchWith(deps({ jobs }))).toBe(2);
    const rows = await concerns();
    expect(rows).toHaveLength(2);
    const [workflowLevel] = rows.filter((r) => r.title.endsWith('security が失敗しています'));
    expect(workflowLevel.content).toContain('zizmor');
    expect(workflowLevel.content).not.toContain('osv-scanner');
    expect(rows.filter((r) => r.title.includes(OSV_JOB))).toHaveLength(1);
  });

  it('起票した懸念をタスクにすると制約と完了条件が入る', async () => {
    await runCiWatchWith(deps());
    const taskId = await convertConcernToTask((await only()).id);
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId ?? 0 } });
    for (const sentence of [
      '変更はロックファイル、版を上げるための依存の指定（package.json、pnpm-workspace.yaml など）、直しを確かめるテストに限る',
      'worktree で install しない',
      'osv-scanner の除外に足して緑にしない',
      '表の各行が修正版以上',
    ]) {
      expect(task.constraints).toContain(sentence);
      expect(task.acceptanceCriteria).toContain(sentence);
    }
    expect(task.title.startsWith('[Bug]')).toBe(true);
  });
});
