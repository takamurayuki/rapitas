/**
 * verify-draft-shadow テスト
 *
 * 影の実行の ndjson が、タスクID・両判定・一致フラグだけを1タスク1行で持つことを固定する。
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { appendShadowRecord, buildShadowRecord, readPromotionStats } from './verify-draft-shadow';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'vds-'));
  dirs.push(d);
  return d;
};
const now = new Date(2026, 11, 2, 9, 0, 0);

test('行のキー集合と一致フラグを固定する', () => {
  const same = buildShadowRecord(
    { taskId: 1626, withDraft: 'pass', withoutDraft: 'pass', reasonCodes: [] },
    now,
  );
  expect(Object.keys(same).sort()).toEqual(
    ['agree', 'at', 'reasonCodes', 'taskId', 'v', 'withDraft', 'withoutDraft'].sort(),
  );
  expect(same).toMatchObject({ v: 1, taskId: 1626, agree: true });
  const diff = buildShadowRecord(
    {
      taskId: 7,
      withDraft: 'fail',
      withoutDraft: 'pass',
      reasonCodes: ['criteria-machine-failed'],
    },
    now,
  );
  expect(diff.agree).toBe(false);
  expect(diff.reasonCodes).toEqual(['criteria-machine-failed']);
});

test('日付別ファイルに1行ずつ追記し、同一タスクの再記録は2行になる', async () => {
  const dir = tmp();
  const rec = buildShadowRecord(
    { taskId: 1626, withDraft: 'pass', withoutDraft: 'pass', reasonCodes: [] },
    now,
  );
  expect(await appendShadowRecord(rec, dir, now)).toBe(true);
  expect(await appendShadowRecord(rec, dir, now)).toBe(true);
  const lines = readFileSync(join(dir, 'verify-draft-shadow-2026-12-02.ndjson'), 'utf8')
    .trim()
    .split('\n');
  expect(lines).toHaveLength(2);
  expect(JSON.parse(lines[0])).toEqual(rec);
});

test('保存先を作れなくても例外を投げず false を返す', async () => {
  const dir = tmp();
  const blocker = join(dir, 'file');
  writeFileSync(blocker, 'x');
  const rec = buildShadowRecord(
    { taskId: 1, withDraft: 'pass', withoutDraft: 'pass', reasonCodes: [] },
    now,
  );
  expect(await appendShadowRecord(rec, join(blocker, 'sub'), now)).toBe(false);
});

test('既定の記録先は計画指定の rapitas-desktop/.data/logs になる', async () => {
  const mkdir = spyOn(fs, 'mkdir').mockResolvedValue(undefined);
  const append = spyOn(fs, 'appendFile').mockResolvedValue(undefined);
  try {
    const rec = buildShadowRecord(
      { taskId: 1626, withDraft: 'pass', withoutDraft: 'pass', reasonCodes: [] },
      now,
    );
    expect(await appendShadowRecord(rec, undefined, now)).toBe(true);
    expect(append.mock.calls[0][0]).toBe(
      resolve(
        import.meta.dir,
        '../../../../rapitas-desktop/.data/logs/verify-draft-shadow-2026-12-02.ndjson',
      ),
    );
  } finally {
    mkdir.mockRestore();
    append.mockRestore();
  }
});

// ---- 昇格統計（基準: 50件以上・一致98%以上・余分差し戻し2%以下） ----
type Verdict = 'pass' | 'fail';
function rec(taskId: number, withDraft: Verdict, withoutDraft: Verdict, at = now) {
  return JSON.stringify(
    buildShadowRecord({ taskId, withDraft, withoutDraft, reasonCodes: [] }, at),
  );
}
function writeDay(dir: string, day: string, lines: string[]) {
  writeFileSync(join(dir, 'verify-draft-shadow-' + day + '.ndjson'), lines.join('\n') + '\n');
}
/** n 件のうち extra 件が旧pass・新fail、disagree 件が旧fail・新pass。 */
function fill(dir: string, n: number, extra: number, disagree = 0) {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    if (i < extra) lines.push(rec(i, 'fail', 'pass'));
    else if (i < extra + disagree) lines.push(rec(i, 'pass', 'fail'));
    else lines.push(rec(i, 'pass', 'pass'));
  }
  writeDay(dir, '2026-12-02', lines);
}
const stats = (dir: string) => readPromotionStats(now, dir);

test('昇格統計: 0件・存在しない保存先・49件は ready:false', async () => {
  expect((await stats(join(tmp(), 'none'))).ready).toBe(false);
  const dir = tmp();
  fill(dir, 49, 0);
  const s = await stats(dir);
  expect(s.count).toBe(49);
  expect(s.ready).toBe(false);
});

test('昇格統計: 50件かつ基準内で ready:true（余分差し戻し1/50=2%はちょうど許容）', async () => {
  const dir = tmp();
  fill(dir, 50, 0);
  expect((await stats(dir)).ready).toBe(true);
  fill(dir, 50, 1);
  const s = await stats(dir);
  expect(s.extraRejectRate).toBeCloseTo(0.02);
  expect(s.agreeRate).toBeCloseTo(0.98);
  expect(s.ready).toBe(true);
});

test('昇格統計: 一致率97%・余分差し戻し3%（60件中2件）は ready:false', async () => {
  const dir = tmp();
  fill(dir, 100, 0, 3);
  const a = await stats(dir);
  expect(a.agreeRate).toBeCloseTo(0.97);
  expect(a.ready).toBe(false);
  fill(dir, 100, 3);
  const b = await stats(dir);
  expect(b.extraRejectRate).toBeCloseTo(0.03);
  expect(b.ready).toBe(false);
});

test('昇格統計: 同一タスクは最新1行に重複を除き、壊れた行と14日より古い日は無視する', async () => {
  const dir = tmp();
  const lines = [rec(1, 'fail', 'pass', new Date(2026, 11, 1)), rec(1, 'pass', 'pass')];
  lines.push('{oops', '{"v":2}', '');
  writeDay(dir, '2026-12-02', lines);
  writeDay(dir, '2026-11-01', [rec(9, 'fail', 'pass', new Date(2026, 10, 1))]);
  const s = await stats(dir);
  expect(s.count).toBe(1);
  expect(s.agreeRate).toBe(1);
});

test('昇格統計: 読み取りが失敗したら ready:false（閉じる側）', async () => {
  const dir = tmp();
  fill(dir, 60, 0);
  const spy = spyOn(fs, 'readFile').mockRejectedValue(new Error('EIO'));
  try {
    expect((await stats(dir)).ready).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

test('昇格統計: 基準達成の直後に不一致を追記した1回目の読み取りで ready:false（キャッシュしない）', async () => {
  const dir = tmp();
  fill(dir, 50, 0);
  expect((await readPromotionStats(now, dir)).ready).toBe(true);
  const later = new Date(now.getTime() + 1000);
  const lines = Array.from({ length: 50 }, (_, i) => rec(i, 'fail', 'pass', later));
  writeDay(dir, '2026-12-03', lines);
  expect((await readPromotionStats(later, dir)).ready).toBe(false);
});

test('昇格統計: 古い・不正な at の行は当日ファイルにあっても数えない', async () => {
  const hours = (h: number) => new Date(now.getTime() - h * 3600_000);
  const stale = Array.from({ length: 50 }, (_, i) => rec(i, 'pass', 'pass', hours(337)));
  const dir = tmp();
  writeDay(dir, '2026-12-02', stale);
  expect((await stats(dir)).count).toBe(0);
  const broken = Array.from({ length: 50 }, (_, i) =>
    JSON.stringify({ ...JSON.parse(rec(i, 'pass', 'pass')), at: 'not-a-date' }),
  );
  const dir2 = tmp();
  writeDay(dir2, '2026-12-02', broken);
  const s = await stats(dir2);
  expect(s.count).toBe(0);
  expect(s.ready).toBe(false);
});

test('昇格統計: 14日の境界（13日23時間は対象、14日1分は除外）と未来の at', async () => {
  const at = (ms: number) => new Date(now.getTime() + ms);
  const H = 3600_000;
  const dir = tmp();
  writeDay(dir, '2026-12-02', [
    rec(1, 'pass', 'pass', at(-(13 * 24 + 23) * H)),
    rec(2, 'pass', 'pass', at(-(14 * 24 * H + 60_000))),
    rec(3, 'pass', 'pass', at(4 * 60_000)),
    rec(4, 'pass', 'pass', at(6 * 60_000)),
  ]);
  const s = await stats(dir);
  expect(s.count).toBe(2);
});
