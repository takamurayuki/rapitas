/**
 * plan-decision-eval.test
 *
 * Replays the 34 stored supervisor answers against the judge as it is. No model
 * is called: replies were captured by scripts/plan-decision/capture-judge-replies.ts
 * with the requested model ID. Only the judge that stays in the code is replayed; the
 * figures of the rejected fix are not pinned here (they are recorded in verify.md).
 */
import { describe, test, expect, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import { hashText } from './description-sections';
import {
  assertValidationAfterNotTaken,
  assignSplits,
  countUnreplayable,
  decideAdoption,
  parseCaptureArgs,
  type EvalCase,
  type EvalReply,
  heldJudge,
  validationReviseMissed,
  loadAfterReplies,
  loadEvalCases,
  measure,
  replay,
} from './plan-decision-eval';

const sendAIMessage = mock(async () => {
  throw new Error('保存応答の再生中にモデルを呼び出しました');
});
mock.module('../../../utils/ai-client', () => aiClientStub({ sendAIMessage }));

const MODEL = 'claude-sonnet-4-5-20250929';
const cases = loadEvalCases();
const replies = loadAfterReplies();

describe('取得スクリプトの保存先の排他制御', () => {
  test('別の取得が進行中なら CLI は検証用の応答を読む前に拒否する', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'rapitas-capture-'));
    try {
      const dir = join(cwd, 'services/workflow/plan-decision/__fixtures__');
      const out = join(dir, 'plan-decision-eval-replies.json');
      mkdirSync(`${out}.lock`, { recursive: true });
      writeFileSync(out, '['); // 読み取りに進んだ場合は解析エラー。モデルは呼ばれない。
      const script = join(
        import.meta.dir,
        '../../../scripts/plan-decision/capture-judge-replies.ts',
      );
      const result = Bun.spawnSync(
        [process.execPath, script, '--model', MODEL, '--phase', 'after', '--split', 'validation'],
        { cwd },
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain('EEXIST');
      expect(readFileSync(out, 'utf8')).toBe('[');
      expect(readdirSync(`${out}.lock`)).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('初回取得中の二重実行と保存後の再取得を拒否し、先行の応答だけを残す', async () => {
    const { captureReplies } = await import('../../../scripts/plan-decision/capture-judge-replies');
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-capture-'));
    try {
      const out = join(dir, 'replies.json');
      const rows = [cases.find((c) => c.split === 'validation')!];
      const args = parseCaptureArgs({ model: MODEL, phase: 'after', split: 'validation' });
      const second = mock(async () => '二重取得');
      const retry = () => captureReplies(out, rows, args, second);
      await captureReplies(out, rows, args, async () => {
        await expect(retry()).rejects.toThrow('EEXIST');
        return '先行の応答';
      });
      await expect(retry()).rejects.toThrow('already captured');
      expect(second).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual([
        expect.objectContaining({ taskId: rows[0].taskId, phase: 'after', reply: '先行の応答' }),
      ]);
      expect(readdirSync(dir)).toEqual(['replies.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('破損した保存データを空扱いせず、読み取り失敗後もロックを解放する', async () => {
    const { captureReplies } = await import('../../../scripts/plan-decision/capture-judge-replies');
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-capture-'));
    try {
      const out = join(dir, 'replies.json');
      writeFileSync(out, '[');
      const request = mock(async () => '応答');
      const args = parseCaptureArgs({ model: MODEL, phase: 'baseline' });
      await expect(captureReplies(out, [cases[0]], args, request)).rejects.toThrow(SyntaxError);
      expect(request).not.toHaveBeenCalled();
      expect(readFileSync(out, 'utf8')).toBe('[');
      expect(readdirSync(dir)).toEqual(['replies.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('plan-decision evaluation data', () => {
  test('34 cases, 23 keep and 11 revise, each with plan, decisions, answer and reason', () => {
    expect(cases).toHaveLength(34);
    expect(cases.filter((c) => c.selectedKey === 'keep')).toHaveLength(23);
    expect(cases.filter((c) => c.selectedKey === 'revise')).toHaveLength(11);
    for (const c of cases) {
      expect(c.plan.length).toBeGreaterThan(0);
      expect(hashText(c.plan)).toBe(c.planHash);
      expect(c.decisions.length).toBeGreaterThan(0);
      expect(c.answerText.length).toBeGreaterThan(0); // the answer carries its reason inline
      expect(c.recordedConflicts.length).toBeGreaterThan(0);
    }
  });

  test('eval cases count unreplayable with reason: none are unreplayable', () => {
    expect(cases.filter((c) => c.plan.length === 0 || c.decisions.length === 0)).toHaveLength(0);
  });

  const TASK_IDS = [
    1664, 1595, 1603, 1740, 1714, 1768, 1605, 1698, 1774, 1780, 1628, 1576, 1781, 1654, 1654, 1764,
    1804, 1813, 1818, 1818, 1821, 1827, 1834, 1819, 1848, 1861, 1845, 1854, 1799, 1875, 1888, 1888,
    1888, 1882,
  ];
  const VALIDATION = [2, 3, 7, 9, 10, 14, 15, 17, 18, 20, 21, 24, 25, 28, 31, 33];

  test('eval stored split matches per-kind alternation', () => {
    expect(cases.map((c) => c.taskId)).toEqual(TASK_IDS);
    expect(cases.flatMap((c, i) => (c.split === 'validation' ? [i] : []))).toEqual(VALIDATION);
    expect(cases.filter((c) => c.split === 'tune')).toHaveLength(18);
    expect(cases.filter((c) => c.split === 'tune' && c.selectedKey === 'keep')).toHaveLength(12);
    expect(
      cases.filter((c) => c.split === 'validation' && c.selectedKey === 'revise'),
    ).toHaveLength(5);
    expect(assignSplits(cases)).toEqual(cases.map((c) => c.split));
  });

  test('eval split alternates per kind by task id', () => {
    const rows = [
      { taskId: 20, selectedKey: 'keep' },
      { taskId: 10, selectedKey: 'revise' },
      { taskId: 10, selectedKey: 'keep' },
      { taskId: 20, selectedKey: 'revise' },
    ].map((row) => ({ ...row, answeredAt: cases[0].answeredAt }));
    expect(assignSplits(rows)).toEqual(['validation', 'tune', 'tune', 'validation']);
    expect(assignSplits([])).toEqual([]);
  });

  test('eval split orders duplicate task ids by answeredAt', () => {
    // 時刻順は元の位置で 1 → 2 → 3 → 0。同時刻の 1 と 2 は入力順を保つ。
    const rows = [3, 1, 1, 2].map((time) => ({
      taskId: 1888,
      selectedKey: 'keep',
      answeredAt: new Date(time).toISOString(),
    }));
    expect(assignSplits(rows)).toEqual(['validation', 'tune', 'validation', 'tune']);
  });

  test('eval loader keeps stored split', () => {
    // 1件なら規則上は必ず調整用。検証用として保存した入力で再計算を検出する。
    const stored = { ...cases[0], split: 'validation' };
    const loaded = loadEvalCases(() => JSON.stringify({ cases: [stored] }));
    expect(loaded).toHaveLength(1);
    expect(loaded[0].split).toBe('validation');
    expect(assignSplits(loaded)).toEqual(['tune']);
  });

  test('評価データの読み取りに失敗した場合は空の測定結果にしない', () => {
    const read = () => {
      throw new Error('評価データを読み取れません');
    };
    expect(() => loadEvalCases(read)).toThrow('評価データを読み取れません');
    expect(() => loadEvalCases(() => '{"cases":[')).toThrow(SyntaxError);
  });

  test('every stored reply names the case and split at its index', () => {
    for (const r of replies) {
      expect(r.taskId).toBe(TASK_IDS[r.index]);
      expect((r as EvalReply & { split?: string }).split).toBe(cases[r.index].split);
    }
  });

  test('replies that disagree with their case are refused, not mixed', () => {
    const flip = (r: EvalReply) => ({
      ...r,
      split: r.index === 2 ? 'tune' : (r as EvalReply & { split?: string }).split,
    });
    expect(() => measure(cases, replies.map(flip))).toThrow('does not match');
    const swapped = [...cases];
    [swapped[0], swapped[2]] = [swapped[2], swapped[0]];
    expect(() => measure(swapped, replies)).toThrow('does not match');
    const wrongTask = replies.map((r) => (r.index === 5 ? { ...r, taskId: 9999 } : r));
    expect(() => measure(cases, wrongTask)).toThrow('does not match');
    expect(() => validationReviseMissed(cases, wrongTask, () => 'conflict')).toThrow(
      'does not match',
    );
  });

  test('eval replies all use claude-sonnet-4-5-20250929', () => {
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.every((r) => r.model === MODEL)).toBe(true);
  });

  test('baseline replies contain no new note kinds', () => {
    const baseline = replies.filter((r) => r.phase === 'baseline');
    expect(baseline).toHaveLength(34);
    for (const r of baseline) expect(r.reply ?? '').not.toMatch(/"(superseded|other_scope)"/);
  });

  test('eval validation after captured once', () => {
    const afters = replies.filter((r) => r.phase === 'after');
    expect(afters).toHaveLength(34); // tune: latest of its runs; validation: exactly one run
    const keys = afters.map((r) => r.index);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('eval replay never calls the model', () => {
    expect(heldJudge(cases[0], replies.find((r) => r.index === 0 && r.phase === 'baseline')!)).toBe(
      'conflict',
    );
    for (const phase of ['baseline', 'after'] as const) {
      const verdicts = replay(cases, replies, phase, heldJudge);
      expect(replay(cases, [...replies].reverse(), phase, heldJudge)).toEqual(verdicts);
    }
    expect(sendAIMessage).not.toHaveBeenCalled();
  });
});

describe('plan-decision evaluation numbers (judge as it is)', () => {
  const m = measure(cases, replies);

  test('保存応答の両段階を同じ判定で集計し、検証用の見逃しを抽出する', () => {
    const missed = validationReviseMissed(cases, replies, heldJudge);
    for (const phase of ['baseline', 'after'] as const) {
      const verdicts = replay(cases, replies, phase, heldJudge);
      for (const split of ['tune', 'validation'] as const) {
        for (const key of ['keep', 'revise'] as const) {
          const rows = cases
            .map((c, i) => ({ ...c, verdict: verdicts[i] }))
            .filter((c) => c.split === split && c.selectedKey === key);
          const conflicts = rows.filter((c) => c.verdict === 'conflict').length;
          const failed = rows.filter((c) => c.verdict === 'capture_failed').length;
          if (phase === 'baseline') {
            expect(conflicts).toBe(m[split][`${key}BaselineConflict`]);
          } else if (split === 'validation' && key === 'revise') {
            expect(missed).toEqual(
              rows.filter((c) => c.verdict !== 'conflict').map((c) => c.taskId),
            );
          }
          console.info(
            `${phase} ${split} ${key} 食い違い ${conflicts}/${rows.length} 取得失敗 ${failed}`,
          );
        }
      }
    }
    console.info(`再生日時 ${new Date().toISOString()} 検証用 revise 見逃し ${missed.join(', ')}`);
  });

  test('eval counts capture_failed separately', () => {
    expect(m.baselineFailed).toBe(8);
    expect(
      measure(
        cases,
        replies.filter((r) => r.index !== 0),
      ).baselineFailed,
    ).toBe(9);
  });

  test('baseline: keep cases judged a conflict, tune and validation', () => {
    // Failed captures are excluded from the conflict count, so these are lower bounds.
    expect(m.tune.keepBaselineConflict).toBe(3);
    expect(m.validation.keepBaselineConflict).toBe(2);
  });

  test('baseline: the judge already misses revise cases with the production model', () => {
    expect(m.tune.reviseBaselineConflict).toBe(3);
    expect(m.validation.reviseBaselineConflict).toBe(2);
  });

  test('stored model is the requested id; the id the CLI served is not recorded', () => {
    // The CLI maps any sonnet id to the alias "sonnet", so equality of this field proves the
    // request, not the model that answered. Recorded as a known limit of criterion 2.
    expect(new Set(replies.map((r) => r.model))).toEqual(new Set([MODEL]));
    expect(replies.some((r) => 'servedModel' in r)).toBe(false);
  });

  test('eval treats zero or missing validation figures as hold', () => {
    expect(measure([], []).validation.revise).toBe(0);
    expect(measure([], []).validation.keepBaselineConflict).toBe(0);
  });

  test('eval replies record requested model and cli alias', () => {
    // The alias is what the CLI is started with; the id that answered is not observable (known limit).
    for (const r of replies) {
      expect(r.model).toBe(MODEL);
      expect((r as { cliAlias?: string }).cliAlias).toBe('sonnet');
    }
  });

  test('eval treats empty validation revise as hold', () => {
    const f = {
      validationRevise: 0,
      validationReviseMissed: 0,
      keepBaselineConflict: 2,
      keepAfterConflict: 0,
    };
    expect(decideAdoption(f)).toBe('hold');
  });

  test('eval treats zero validation baseline as hold', () => {
    const f = {
      validationRevise: 5,
      validationReviseMissed: 0,
      keepBaselineConflict: 0,
      keepAfterConflict: 0,
    };
    expect(decideAdoption(f)).toBe('hold');
    expect(decideAdoption({ ...f, keepBaselineConflict: 2, keepAfterConflict: 1 })).toBe('adopt');
    expect(decideAdoption({ ...f, keepBaselineConflict: 2, validationReviseMissed: 1 })).toBe(
      'hold',
    );
    expect(decideAdoption({ ...f, keepBaselineConflict: 2, keepAfterConflict: 2 })).toBe('hold');
  });

  test('evaluation takes the judge as an argument', () => {
    const always = (v: 'conflict' | 'consistent') => () => v;
    expect(validationReviseMissed(cases, replies, always('conflict'))).toEqual([]);
    const validationRevise = cases.filter(
      (c) => c.split === 'validation' && c.selectedKey === 'revise',
    );
    expect(validationReviseMissed(cases, replies, always('consistent'))).toEqual(
      validationRevise.map((c) => c.taskId),
    );
    expect(measure(cases, replies, always('conflict')).validation.keepBaselineConflict).toBe(
      m.validation.keep - 4, // 4 validation keep baselines failed to capture
    );
  });

  test('eval counts failed validation revise as missed', () => {
    const idx = cases.findIndex(
      (c) => c.split === 'validation' && c.selectedKey === 'revise' && c.taskId === 1813,
    );
    const failed = replies.map((r) =>
      r.index === idx && r.phase === 'after' ? { ...r, captureFailed: true, reply: undefined } : r,
    );
    expect(validationReviseMissed(cases, failed, () => 'conflict')).toContain(1813);
    expect(
      validationReviseMissed(
        cases,
        replies.filter((r) => !(r.index === idx && r.phase === 'after')),
        () => 'conflict',
      ),
    ).toContain(1813);
  });

  test('eval cases count unreplayable with reason', () => {
    const empty = { plan: '', decisions: [] } as unknown as EvalCase;
    const noDecisions = { plan: 'p', decisions: [] } as unknown as EvalCase;
    expect(countUnreplayable([empty, noDecisions, cases[0]])).toEqual({
      plan_version_missing: 1,
      decisions_missing: 1,
    });
  });

  test('capture requires model argument', () => {
    expect(() => parseCaptureArgs({ phase: 'baseline' })).toThrow('--model is required');
    expect(() => parseCaptureArgs({ model: MODEL, phase: 'x' })).toThrow('--phase');
    expect(parseCaptureArgs({ model: MODEL, phase: 'after', split: 'tune' }).split).toBe('tune');
  });

  test('capture refuses second validation after', () => {
    const stored = replies.filter((r) => r.phase === 'after');
    expect(() => assertValidationAfterNotTaken(cases, stored)).toThrow('already captured');
    expect(() =>
      assertValidationAfterNotTaken(
        cases,
        replies.filter((r) => r.phase === 'baseline'),
      ),
    ).not.toThrow();
  });

  const quoteReply = (c: EvalCase, planQuote: string) => ({
    index: 0,
    taskId: c.taskId,
    phase: 'baseline' as const,
    source: 'captured_baseline' as const,
    reply: JSON.stringify({
      conflicts: [
        {
          decisionId: c.decisions[0].id,
          decisionQuote: c.decisions[0].text.slice(0, 20),
          planQuote,
          kind: 'rejected',
          reason: 'r',
        },
      ],
    }),
  });

  test('eval replay checks truncated quotes by inclusion', () => {
    const c = cases[0];
    expect(heldJudge(c, quoteReply(c, c.plan.slice(10, 40)))).toBe('conflict');
    expect(heldJudge(c, quoteReply(c, c.plan.slice(10, 15)))).toBe('indeterminate'); // under 8 chars
    expect(heldJudge(c, quoteReply(c, 'この文は計画にありません、引用が存在しない'))).toBe(
      'indeterminate',
    );
  });

  test('eval fixtures load with CRLF', () => {
    const json = JSON.stringify({ cases }, null, 2).replace(/\n/g, '\r\n');
    expect(
      measure(
        loadEvalCases(() => json),
        replies,
      ),
    ).toEqual(m);
    const c = { ...cases[0], plan: cases[0].plan.replace(/\r?\n/g, '\r\n') };
    expect(heldJudge(c, quoteReply(cases[0], cases[0].plan.slice(10, 40)))).toBe('conflict');
  });
});
