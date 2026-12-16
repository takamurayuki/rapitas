/**
 * project-bootstrap-task.scaffold-check.test
 *
 * Pins how a recorded install/check result reaches the environment-setup task body, both
 * through toBootstrapTaskPayload and through the production filer (fileBootstrapTask).
 * Split from project-bootstrap-task.test.ts to keep that file within its size limit.
 */
import { describe, expect, test, afterEach } from 'bun:test';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { toBootstrapTaskPayload } from './project-bootstrap-task';
import { writeScaffoldCheckRecord, type ScaffoldCheckRecord } from './scaffold-check-record';
import { fileBootstrapTask } from '../scheduling/requirement-intake-filers';
import type { RequirementIntakeDeps } from '../scheduling/requirement-intake-types';

describe('toBootstrapTaskPayload — 雛形の検査結果', () => {
  const base = { themeId: 34, projectName: 'X', design: null };
  const failedRecord: ScaffoldCheckRecord = {
    version: 1,
    status: 'failed',
    startedAt: 1,
    finishedAt: 2,
    reason: 'typecheck: 終了コード 2',
    steps: [
      {
        name: 'install',
        command: 'bun install --ignore-scripts',
        status: 'passed',
        exitCode: 0,
        durationMs: 120,
      },
      {
        name: 'typecheck',
        command: 'bun run typecheck',
        status: 'failed',
        exitCode: 2,
        durationMs: 300,
        outputTail: 'TS2304: Cannot find name Foo',
        reason: '終了コード 2',
      },
    ],
  };

  test('failed の記録があるとき落ちた手順と出力の末尾が本文に含まれる', () => {
    const body = toBootstrapTaskPayload({ ...base, scaffoldCheck: failedRecord }).description;
    expect(body).toContain('failed');
    expect(body).toContain('typecheck');
    expect(body).toContain('終了コード 2');
    expect(body).toContain('TS2304: Cannot find name Foo');
  });

  test('出力に ``` が含まれても本文のコードフェンスは壊れない', () => {
    const rec: ScaffoldCheckRecord = {
      ...failedRecord,
      steps: [{ ...failedRecord.steps[1], outputTail: 'a ``` b' }],
    };
    const body = toBootstrapTaskPayload({ ...base, scaffoldCheck: rec }).description;
    expect(body.match(/```/g)?.length).toBe(2);
  });

  // The hashes are sha256(JSON.stringify(payload)) of the output BEFORE scaffoldCheck existed
  // (taken from the HEAD version of this module for themeId 34, projectName X, design null).
  test('記録が無いとき本文は変更前と同一', () => {
    const hash = (hasManifest?: boolean) =>
      createHash('sha256')
        .update(JSON.stringify(toBootstrapTaskPayload({ ...base, hasManifest })))
        .digest('hex');
    const noManifest = '8c716a70a88c11ee4eaf103ceb062c5317687228ee719380cf5a6960b5fafa5b';
    expect(hash(undefined)).toBe(noManifest);
    expect(hash(false)).toBe(noManifest);
    expect(hash(true)).toBe('39fad3cfc2f8a28d7d454409fdd003ea210b53fcbef8481765e742aaa2661b12');
    expect(toBootstrapTaskPayload({ ...base, scaffoldCheck: null })).toEqual(
      toBootstrapTaskPayload(base),
    );
  });

  test('running の記録のとき本文に結果未確定と書かれ passed とは書かれない', () => {
    const running: ScaffoldCheckRecord = { version: 1, status: 'running', startedAt: 1, steps: [] };
    const body = toBootstrapTaskPayload({ ...base, scaffoldCheck: running }).description;
    expect(body).toContain('検査は実行中で結果は未確定');
    expect(body).not.toContain('結果: passed');
    expect(body).not.toMatch(/: passed/);
  });

  test('passed と not_run はそれぞれ要約と理由が書かれる', () => {
    const passed: ScaffoldCheckRecord = {
      version: 1,
      status: 'passed',
      startedAt: 1,
      steps: [
        {
          name: 'install',
          command: 'bun install --ignore-scripts',
          status: 'passed',
          durationMs: 5,
        },
      ],
    };
    expect(toBootstrapTaskPayload({ ...base, scaffoldCheck: passed }).description).toContain(
      '結果: passed',
    );
    const notRun: ScaffoldCheckRecord = {
      version: 1,
      status: 'not_run',
      startedAt: 1,
      reason: 'マニフェスト無し',
      steps: [],
    };
    expect(toBootstrapTaskPayload({ ...base, scaffoldCheck: notRun }).description).toContain(
      'マニフェスト無し',
    );
  });
});

describe('fileBootstrapTask — 本番の入口から記録が本文に届く', () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function setup(record?: ScaffoldCheckRecord, raw?: string) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-file-'));
    fs.mkdirSync(path.join(dir, '.git'));
    if (record) writeScaffoldCheckRecord(dir, record);
    if (raw !== undefined) {
      fs.mkdirSync(path.join(dir, '.git', 'rapitas'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.git', 'rapitas', 'scaffold-check.json'), raw);
    }
    const created: Array<{ description: string }> = [];
    const deps = {
      readDesign: async () => null,
      createTask: async (payload: { description: string }) => {
        created.push(payload);
        return { id: 1 };
      },
    } as unknown as RequirementIntakeDeps;
    return { created, deps };
  }

  test('fileBootstrapTask は failed の記録を本文に載せる', async () => {
    const { created, deps } = setup({
      version: 1,
      status: 'failed',
      startedAt: 1,
      steps: [
        {
          name: 'lint',
          command: 'bun run lint',
          status: 'failed',
          exitCode: 1,
          durationMs: 9,
          outputTail: 'LINT-BOOM',
        },
      ],
    });
    expect(await fileBootstrapTask(34, dir, 'develop', [], deps)).toBe(1);
    expect(created[0].description).toContain('LINT-BOOM');
  });

  test('記録が無い・壊れているときの本文は記録を載せない', async () => {
    const badShape = JSON.stringify({ version: 1, status: 'failed', startedAt: 1, steps: [null] });
    for (const raw of [undefined, '{broken', badShape]) {
      const { created, deps } = setup(undefined, raw);
      await fileBootstrapTask(34, dir, 'develop', [], deps);
      expect(created[0].description).not.toContain('雛形の検査結果');
      fs.rmSync(dir, { recursive: true, force: true });
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-file-'));
  });
});
