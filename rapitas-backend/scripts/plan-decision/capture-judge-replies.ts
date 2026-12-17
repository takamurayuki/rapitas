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
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  assertValidationAfterNotTaken,
  loadEvalCases,
  parseCaptureArgs,
} from '../../services/workflow/plan-decision/plan-decision-eval';

const DIR = 'services/workflow/plan-decision/__fixtures__';
const OUT = `${DIR}/plan-decision-eval-replies.json`;

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const { model, phase, split } = parseCaptureArgs({
  model: arg('model'),
  phase: arg('phase'),
  split: arg('split'),
});

// NOTE: Wraps sendAIMessage to keep the raw reply and to pin the model by name;
// the judge's exports stay unchanged.
const raw: { reply?: string } = {};
const real = { ...(await import('../../utils/ai-client')) };
const realSend = real.sendAIMessage;
mock.module('../../utils/ai-client', () => ({
  ...real,
  sendAIMessage: async (...args: Parameters<typeof real.sendAIMessage>) => {
    const res = await realSend({ ...args[0], model: model! });
    raw.reply = res.content;
    return res;
  },
}));
const { toCliModelAlias } = await import('../../utils/ai-client/cli-model-alias');
const { judgePlanAgainstDecisions } =
  await import('../../services/workflow/plan-decision/plan-decision-judge');
type Stored = Record<string, unknown> & { index: number; phase: string };
const cases = loadEvalCases();
let stored: Stored[] = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : [];
if (phase === 'after' && split !== 'tune') assertValidationAfterNotTaken(cases, stored);

for (const [i, c] of cases.entries()) {
  if (split !== 'all' && c.split !== split) continue;
  if (stored.some((r) => r.index === i && r.phase === phase) && phase === 'baseline') continue;
  raw.reply = undefined;
  await judgePlanAgainstDecisions(c.plan, c.decisions, 180_000);
  stored = stored.filter((r) => !(r.index === i && r.phase === phase));
  stored.push({
    index: i,
    taskId: c.taskId,
    split: c.split,
    phase,
    source: phase === 'baseline' ? 'captured_baseline' : 'captured_after',
    capturedAt: new Date().toISOString(),
    model,
    // NOTE: The Claude CLI is started with this alias, not the full id; the id actually served is not observable.
    cliAlias: toCliModelAlias(model),
    ...(raw.reply ? { reply: raw.reply } : { captureFailed: true }),
  });
  writeFileSync(OUT, JSON.stringify(stored, null, 2));
  console.log(i, c.taskId, c.split, raw.reply ? 'ok' : 'FAILED');
}
