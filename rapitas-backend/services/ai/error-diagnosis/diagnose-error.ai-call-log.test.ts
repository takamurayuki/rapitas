/**
 * diagnoseErrorWithLlm ai-call-log tests
 *
 * The diagnosis calls callClaudeCli directly, so it records through recordAiCall itself.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const calls: unknown[][] = [];
let cliImpl: () => Promise<{ content: string; inputTokens?: number; outputTokens?: number }>;
mock.module('../../../utils/ai-client/claude-cli-provider', () => ({
  callClaudeCli: (...a: unknown[]) => {
    calls.push(a);
    return cliImpl();
  },
}));

import { diagnoseErrorWithLlm } from './diagnose-error';
import { getAiCallLogPath } from '../../../utils/ai-client/ai-call-log';

let dir: string;
const saved = { d: process.env.RAPITAS_DATA_DIR, a: process.env.RAPITAS_AUX_AI };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'diag-call-'));
  process.env.RAPITAS_DATA_DIR = dir;
  process.env.RAPITAS_AUX_AI = 'cli';
  calls.length = 0;
});
afterEach(() => {
  for (const [k, v] of [
    ['RAPITAS_DATA_DIR', saved.d],
    ['RAPITAS_AUX_AI', saved.a],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});
const rows = () =>
  existsSync(getAiCallLogPath())
    ? readFileSync(getAiCallLogPath(), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const input = {
  taskId: 1,
  phase: 'implementer',
  fromProvider: 'claude',
  fromModel: null,
  errorBlob: 'SECRET-ERR boom',
};

describe('diagnoseErrorWithLlm records', () => {
  test('診断の呼び出しが 1 行記録される', async () => {
    cliImpl = async () => ({ content: 'not json SECRET-REPLY', inputTokens: 7, outputTokens: 3 });
    await diagnoseErrorWithLlm(input);
    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      caller: 'error-diagnosis',
      provider: 'claude-cli',
      inputTokens: 7,
      outputTokens: 3,
      ok: true,
    });
    expect(readFileSync(getAiCallLogPath(), 'utf8')).not.toContain('SECRET');
    expect(calls).toHaveLength(1);
  });

  test('失敗時は ok:false', async () => {
    cliImpl = async () => {
      throw new Error('SECRET-ERR');
    };
    await diagnoseErrorWithLlm(input);
    expect(rows()[0]).toMatchObject({ ok: false, inputTokens: null, outputTokens: null });
  });
});
