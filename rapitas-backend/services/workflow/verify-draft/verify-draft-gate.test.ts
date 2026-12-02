/**
 * verify-draft-gate テスト
 *
 * 設定の既定値（使わない・影の実行は有効）、合流が差し戻す一方向であること、
 * 影の実行が例外を出さず両判定を記録することを固定する。
 */
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isVerifyDraftEnabled, isVerifyDraftShadowEnabled } from './verify-draft-config';
import { applyDraftRejections, evaluateNewMethod, observeDraftShadow } from './verify-draft-gate';
import * as shadow from './verify-draft-shadow';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const md = (status: string) =>
  '```json:verify-criteria\n' +
  JSON.stringify({ version: 1, criteria: [{ index: 1, status, checks: ['test'] }] }) +
  '\n```\n';
const failing = {
  job: {
    status: 'completed',
    checks: [{ name: 'test', ran: true, ok: false, errorCount: 1 }],
  },
};
const passing = { ok: true, severity: 0, summary: '' };

test('既定値: 下書きは使わない・影の実行は有効', () => {
  expect(isVerifyDraftEnabled({})).toBe(false);
  expect(isVerifyDraftEnabled({ RAPITAS_VERIFY_DRAFT_USE: '' })).toBe(false);
  expect(isVerifyDraftShadowEnabled({})).toBe(true);
});

test('設定の表記揺れ: 1/true/大文字/空白で使用オン、0/false で影オフ', () => {
  for (const v of ['1', 'true', 'TRUE', ' true ']) {
    expect(isVerifyDraftEnabled({ RAPITAS_VERIFY_DRAFT_USE: v })).toBe(true);
  }
  expect(isVerifyDraftEnabled({ RAPITAS_VERIFY_DRAFT_USE: 'yes' })).toBe(false);
  expect(isVerifyDraftShadowEnabled({ RAPITAS_VERIFY_DRAFT_SHADOW: '0' })).toBe(false);
  expect(isVerifyDraftShadowEnabled({ RAPITAS_VERIFY_DRAFT_SHADOW: 'false' })).toBe(false);
});

const on = { enabled: true, shadowEnabled: true, recorded: true, promoted: async () => true };
const passingJob = {
  job: { status: 'completed', checks: [{ name: 'test', ran: true, ok: true, errorCount: 0 }] },
};

test('使用フラグがオフなら入力をそのまま返す', async () => {
  const r = await applyDraftRejections(passing, md('met'), failing, { ...on, enabled: false });
  expect(r).toBe(passing);
});

test('3条件が揃い食い違えば ok:false・severity 80・要約に機械結果を足す', async () => {
  const r = await applyDraftRejections(passing, md('met'), failing, on);
  expect(r.ok).toBe(false);
  expect(r.severity).toBe(80);
  expect(r.summary).toContain('criteria-machine-failed');
  expect(r.summary).toContain('test');
});

test('基準未達（promoted が false・例外）や影の実行オフでは使用オンでも合流しない', async () => {
  const cases = [
    { ...on, promoted: async () => false },
    {
      ...on,
      promoted: async () => {
        throw new Error('read failed');
      },
    },
    { ...on, shadowEnabled: false },
  ];
  for (const deps of cases) {
    expect(await applyDraftRejections(passing, md('met'), failing, deps)).toBe(passing);
  }
});

test('今回の記録が書けていない（recorded が false・未指定）なら昇格済みでも合流しない', async () => {
  expect(await applyDraftRejections(passing, md('met'), failing, { ...on, recorded: false })).toBe(
    passing,
  );
  const { recorded: _omit, ...omitted } = on;
  expect(await applyDraftRejections(passing, md('met'), failing, omitted)).toBe(passing);
});

test('基準割れの記録を書いた直後の1回目の判定は旧方式に戻る（毎回読み直す）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vdg-'));
  dirs.push(dir);
  const at = new Date();
  const rows = Array.from({ length: 50 }, (_, i) =>
    shadow.buildShadowRecord(
      { taskId: 100 + i, withDraft: 'pass', withoutDraft: 'pass', reasonCodes: [] },
      at,
    ),
  );
  for (const r of rows) await shadow.appendShadowRecord(r, dir, at);
  const deps = { enabled: true, shadowEnabled: true, recorded: true, dir };
  const merged = await applyDraftRejections(passing, md('met'), failing, deps);
  expect(merged.ok).toBe(false);
  // 旧 pass・新 fail の行を2件書く（2/52 = 3.8% > 2%）
  for (const taskId of [1626, 1627]) {
    expect(
      await observeDraftShadow({
        taskId,
        content: md('met'),
        measured: failing,
        validation: passing,
        dir,
      }),
    ).toBe(true);
  }
  expect(await applyDraftRejections(passing, md('met'), failing, deps)).toBe(passing);
});

test('既定の昇格判定は記録0件で閉じている（環境変数だけでは反映されない）', async () => {
  const prev = process.env.RAPITAS_VERIFY_DRAFT_USE;
  process.env.RAPITAS_VERIFY_DRAFT_USE = '1';
  try {
    expect(await applyDraftRejections(passing, md('met'), failing)).toBe(passing);
  } finally {
    if (prev === undefined) delete process.env.RAPITAS_VERIFY_DRAFT_USE;
    else process.env.RAPITAS_VERIFY_DRAFT_USE = prev;
  }
});

test('合格方向には働かない: 既に不合格なら severity を下げず、新方式が合格なら変えない', async () => {
  const bad = { ok: false, severity: 95, summary: '既存の理由' };
  const r = await applyDraftRejections(bad, md('met'), failing, on);
  expect(r.severity).toBe(95);
  expect(r.summary.startsWith('既存の理由')).toBe(true);
  expect(await applyDraftRejections(passing, md('met'), passingJob, on)).toBe(passing);
  expect(await applyDraftRejections(passing, md('met'), undefined, on)).toBe(passing);
  expect(await applyDraftRejections(passing, md('met'), { job: null }, on)).toBe(passing);
});

test('新方式は旧判定と独立: criteria 無しでも検査が failed なら fail、全て合格なら pass', () => {
  const failed = evaluateNewMethod('criteria の無い本文', failing);
  expect(failed.verdict).toBe('fail');
  expect(failed.codes).toEqual(['gate-check-failed']);
  expect(evaluateNewMethod('criteria の無い本文', passingJob).verdict).toBe('pass');
  expect(evaluateNewMethod('', undefined).verdict).toBe('pass');
});

test('合否不明の検査（ok 省略・件数未計測）は新方式で fail になる', () => {
  const unknown = {
    job: { status: 'completed', checks: [{ name: 'lint', ran: true, errorCount: 0 }] },
  };
  const r = evaluateNewMethod('', unknown);
  expect(r.verdict).toBe('fail');
  expect(r.codes).toEqual(['gate-check-indeterminate']);
});

// 新旧の4組み合わせ表（旧 = validateVerify 相当の結果、新 = evaluateNewMethod）
const failOld = { ok: false, severity: 90, summary: 'x' };
const matrix: Array<[string, typeof passing, typeof failing, string, string, boolean]> = [
  ['旧pass・新fail', passing, failing, 'fail', 'pass', false],
  ['旧fail・新fail', failOld, failing, 'fail', 'fail', true],
  ['旧pass・新pass', passing, passingJob, 'pass', 'pass', true],
  ['旧fail・新pass', failOld, passingJob, 'pass', 'fail', false],
];
test.each(matrix)(
  '影の実行 %s',
  async (_n, validation, measured, withDraft, withoutDraft, agree) => {
    const dir = mkdtempSync(join(tmpdir(), 'vdg-'));
    dirs.push(dir);
    const input = { taskId: 1626, content: '', measured, validation, dir };
    expect(await observeDraftShadow(input)).toBe(true);
    const rec = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'));
    expect(rec).toMatchObject({ taskId: 1626, withDraft, withoutDraft, agree });
  },
);

test('観測は壊れた入力でも例外を出さない', async () => {
  const bad = {
    taskId: 3,
    content: undefined as unknown as string,
    validation: passing,
    dir: '\0',
  };
  expect(await observeDraftShadow(bad)).toBe(false);
});

test('影の実行をオフにすると何も書かない', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vdg-'));
  dirs.push(dir);
  const prev = process.env.RAPITAS_VERIFY_DRAFT_SHADOW;
  process.env.RAPITAS_VERIFY_DRAFT_SHADOW = '0';
  try {
    expect(await observeDraftShadow({ taskId: 4, content: '', validation: passing, dir })).toBe(
      false,
    );
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    if (prev === undefined) delete process.env.RAPITAS_VERIFY_DRAFT_SHADOW;
    else process.env.RAPITAS_VERIFY_DRAFT_SHADOW = prev;
  }
});

test('checks の省略混在でも判断を保持し、要約と観測の両方へ理由を渡す', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vdg-'));
  dirs.push(dir);
  const content =
    '```json:verify-criteria\n' +
    JSON.stringify({
      version: 1,
      criteria: [
        { index: 1, status: 'met' },
        { index: 2, status: 'met', checks: ['lint'] },
      ],
    }) +
    '\n```';
  const measured = {
    job: {
      ...failing.job,
      checks: [...failing.job.checks, { name: 'lint', ran: true, ok: true, errorCount: 0 }],
    },
  };
  const result = await applyDraftRejections(passing, content, measured, on);
  expect(result.summary).toContain('criteria-all-met-but-gate-failed');
  expect(result.summary).toContain('test');
  expect(result.ok).toBe(false);
  expect(passing.ok).toBe(true);
  await observeDraftShadow({ taskId: 1626, content, measured, validation: passing, dir });
  const record = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'));
  expect(record).toMatchObject({ withDraft: 'fail', withoutDraft: 'pass', agree: false });
  expect(record.reasonCodes).toContain('criteria-all-met-but-gate-failed');
});

test('観測待機中に停止された保存は修復も完了への前進もしない', async () => {
  mock.module('../../../config', () => ({ prisma: {} }));
  mock.module('../../../config/database', () => ({ prisma: {} }));
  mock.module('../requirement-replan-service', () => ({
    attemptRequirementReplan: async () => ({ committed: false, reason: 'no_mismatch' }),
  }));
  let validation = passing;
  mock.module('../phase-output-validator', () => ({ validateVerify: () => validation }));
  mock.module('../plan-for-verify', () => ({ loadPlanContentForVerify: async () => '' }));
  mock.module('../verify-claim-loader', () => ({ loadMeasuredVerification: async () => failing }));
  const repair = mock(async () => ({ bounced: true, newStatus: 'in_progress' }));
  mock.module('../verify-self-repair', () => ({ attemptVerifyRepair: repair }));
  const { runVerifySaveGate } =
    await import('../../../routes/workflow/handlers/file-save/status-transition-verify-gate');
  const previousEnv = {
    node: process.env.NODE_ENV,
    shadow: process.env.RAPITAS_VERIFY_DRAFT_SHADOW,
  };
  process.env.NODE_ENV = 'development';
  process.env.RAPITAS_VERIFY_DRAFT_SHADOW = '1';
  const append = spyOn(shadow, 'appendShadowRecord');
  try {
    for (const ok of [false, true]) {
      validation = { ok, severity: ok ? 0 : 80, summary: '検証結果' };
      let stopped = false;
      let release!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      append.mockImplementation(async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return true;
      });
      const pending = runVerifySaveGate({
        taskId: 1626,
        currentStatus: 'in_progress',
        savedContent: '',
        assertOwnership: () => {
          if (stopped) throw new Error('保存の所有権を喪失');
        },
      });
      await waiting;
      stopped = true;
      release();
      await expect(pending).rejects.toThrow('保存の所有権を喪失');
      expect(repair).toHaveBeenCalledTimes(0);
    }
  } finally {
    append.mockRestore();
    for (const [key, value] of [
      ['NODE_ENV', previousEnv.node],
      ['RAPITAS_VERIFY_DRAFT_SHADOW', previousEnv.shadow],
    ]) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  }
});
