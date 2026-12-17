/**
 * capture-judge-replies
 *
 * One-off script: runs the CURRENT judge once per evaluation case with a named
 * model and stores the raw reply, so the evaluation test can replay it without a
 * model. Usage:
 *   bun run scripts/plan-decision/capture-judge-replies.ts \
 *     --model <name> --phase baseline|after --split tune|validation|all
 * Never retries a failed case (stored as captureFailed). A validation `after`
 * is taken once only; a second run is refused.
 */
import { mock } from 'bun:test';
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  assertValidationAfterNotTaken,
  type EvalCase,
  loadEvalCases,
  parseCaptureArgs,
} from '../../services/workflow/plan-decision/plan-decision-eval';
import { toCliModelAlias } from '../../utils/ai-client/cli-model-alias';

const DIR = 'services/workflow/plan-decision/__fixtures__';
const OUT = `${DIR}/plan-decision-eval-replies.json`;

type Stored = Record<string, unknown> & { index: number; phase: string };

function readReplies(out: string): Stored[] {
  try {
    return JSON.parse(readFileSync(out, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** 読み取りから最終保存まで排他し、検証用の応答が二重に取得されるのを防ぐ。 */
export async function captureReplies(
  out: string,
  cases: EvalCase[],
  { model, phase, split }: ReturnType<typeof parseCaptureArgs>,
  request: (c: EvalCase) => Promise<string | undefined>,
): Promise<void> {
  const lock = `${out}.lock`;
  const pending = `${lock}/pending.json`;
  mkdirSync(lock, { mode: 0o700 });
  try {
    let stored = readReplies(out);
    if (phase === 'after' && split !== 'tune') assertValidationAfterNotTaken(cases, stored);

    for (const [i, c] of cases.entries()) {
      if (split !== 'all' && c.split !== split) continue;
      if (stored.some((r) => r.index === i && r.phase === phase) && phase === 'baseline') continue;
      const reply = await request(c);
      stored = stored.filter((r) => !(r.index === i && r.phase === phase));
      stored.push({
        index: i,
        taskId: c.taskId,
        split: c.split,
        phase,
        source: phase === 'baseline' ? 'captured_baseline' : 'captured_after',
        capturedAt: new Date().toISOString(),
        model,
        // CLI に渡す別名。実際に応答したモデルの ID は取得できない。
        cliAlias: toCliModelAlias(model),
        ...(reply ? { reply } : { captureFailed: true }),
      });
      // 書き込みが完了した JSON だけを公開し、失敗時は直前の保存内容を残す。
      writeFileSync(pending, JSON.stringify(stored, null, 2) + '\n', { flag: 'wx' });
      renameSync(pending, out);
      console.log(i, c.taskId, c.split, reply ? 'ok' : 'FAILED');
    }
  } finally {
    rmSync(pending, { force: true });
    rmdirSync(lock);
  }
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const options = parseCaptureArgs({
    model: arg('model'),
    phase: arg('phase'),
    split: arg('split'),
  });

  // 本番の判定経路を通し、要求モデルを指定して応答本文を記録する。
  const raw: { reply?: string } = {};
  const real = { ...(await import('../../utils/ai-client')) };
  const realSend = real.sendAIMessage;
  mock.module('../../utils/ai-client', () => ({
    ...real,
    sendAIMessage: async (...args: Parameters<typeof real.sendAIMessage>) => {
      const res = await realSend({ ...args[0], model: options.model });
      raw.reply = res.content;
      return res;
    },
  }));
  const { judgePlanAgainstDecisions } =
    await import('../../services/workflow/plan-decision/plan-decision-judge');
  await captureReplies(OUT, loadEvalCases(), options, async (c) => {
    raw.reply = undefined;
    await judgePlanAgainstDecisions(c.plan, c.decisions, 180_000);
    return raw.reply;
  });
}
