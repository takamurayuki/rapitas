/**
 * candidate-shadow-policy.test
 *
 * When a candidate model may be run in the shadow: the sampling rate (default
 * 0), the candidate ids that have a route, the "never the implementer's own
 * vendor" rule, and the registration of this feature's tests in the CI gate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGateManifest } from '../../../../scripts/gate-manifest-parser';

let runs: Array<{ modelName: string | null }> = [];
let runsError: Error | null = null;
mock.module('../../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findMany: mock(async () => {
        if (runsError) throw runsError;
        return runs;
      }),
    },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const {
  readCandidateShadowConfig,
  isSampledForCandidates,
  resolveCandidate,
  isIndependentOfImplementers,
  loadImplementerVendors,
  isSafeToSend,
} = await import('./candidate-shadow-policy');

beforeEach(() => {
  runs = [];
  runsError = null;
});

describe('設定の読み取り', () => {
  it('何も設定しなければ割合 0・上限 20・候補なし', () => {
    expect(readCandidateShadowConfig({})).toEqual({ rate: 0, dailyCap: 20, candidates: [] });
  });

  it.each([
    ['0', 0],
    ['1', 1],
    ['0.25', 0.25],
    ['.5', 0.5],
    ['1.5', 0],
    ['-0.1', 0],
    ['5e-1', 0],
    ['0x1', 0],
    ['abc', 0],
    ['', 0],
  ])('割合 %p は %p として読む（読めなければ走らせない側）', (raw, rate) => {
    expect(readCandidateShadowConfig({ RAPITAS_CANDIDATE_SHADOW_RATE: raw }).rate).toBe(rate);
  });

  it.each([
    ['0', 0],
    ['3', 3],
    ['', 20],
    ['-1', 0],
    ['1e3', 0],
    ['abc', 0],
    ['9007199254740993', 0],
  ])('上限 %p は %p として読む', (raw, cap) => {
    expect(readCandidateShadowConfig({ RAPITAS_CANDIDATE_SHADOW_DAILY_CAP: raw }).dailyCap).toBe(
      cap,
    );
  });

  it('候補はカンマ区切りで、空白・空要素・重複を除く', () => {
    const config = readCandidateShadowConfig({
      RAPITAS_CANDIDATE_SHADOW_CANDIDATES: ' codex:gpt-a, ,gemini:pro,codex:gpt-a',
    });
    expect(config.candidates).toEqual(['codex:gpt-a', 'gemini:pro']);
  });
});

describe('抜き取り', () => {
  const ids = Array.from({ length: 400 }, (_, i) => i + 1);

  it('割合 0 は常に対象外、1 は常に対象', () => {
    expect(ids.some((id) => isSampledForCandidates(id, 'fp', 0))).toBe(false);
    expect(ids.every((id) => isSampledForCandidates(id, 'fp', 1))).toBe(true);
  });

  it('同じ差分は何度でも同じ結論で、割合に近い数が選ばれる', () => {
    const first = ids.map((id) => isSampledForCandidates(id, 'fp', 0.25));
    expect(ids.map((id) => isSampledForCandidates(id, 'fp', 0.25))).toEqual(first);
    const picked = first.filter(Boolean).length;
    expect(picked).toBeGreaterThan(60);
    expect(picked).toBeLessThan(140);
  });
});

describe('候補の識別子', () => {
  it('Codex の候補は、本番の席と別のラベルを持つ Codex の席になる', () => {
    expect(resolveCandidate('codex:gpt-6.1-sol')).toEqual({
      vendor: 'openai',
      spec: {
        provider: 'chatgpt',
        cliRoute: 'codex',
        model: 'gpt-6.1-sol',
        label: 'candidate:codex:gpt-6.1-sol',
      },
    });
  });

  it('表に無い新しい Codex のモデルも試せる', () => {
    expect(resolveCandidate('codex:gpt-9-new')?.spec.model).toBe('gpt-9-new');
  });

  it('Claude の候補は表の現行モデルだけ', () => {
    expect(resolveCandidate('claude:sonnet')?.vendor).toBe('anthropic');
    // An unknown id would be started as haiku and recorded under another name.
    expect(resolveCandidate('claude:claude-new-9')).toBeNull();
  });

  it('Antigravity の候補は google の席になり、本番と別のラベルを持つ', () => {
    expect(resolveCandidate('agy:gemini-4-hydrogen-medium')).toEqual({
      vendor: 'google',
      spec: {
        provider: 'gemini',
        cliRoute: 'agy',
        model: 'gemini-4-hydrogen-medium',
        label: 'candidate:agy:gemini-4-hydrogen-medium',
      },
    });
  });

  it.each([
    'agy:claude-opus-5-5',
    'agy:gpt-6.1-sol',
    'agy:Gemini-4-neon',
    'agy:gemini-4_neon',
    'agy:--help',
    'agy:ｇｅｍｉｎｉ-4',
    'agy:',
    'AGY:gemini-4-neon',
  ])('Antigravity に渡せない識別子 %p は実行しない', (key) => {
    expect(resolveCandidate(key)).toBeNull();
  });

  it.each([
    'gemini:gemini-pro',
    'codex:claude-opus-5-5',
    'codex:gemini-pro',
    'codex:gpt-a; rm -rf /',
    'codex:-c',
    'codex:',
    'gpt-6.1-sol',
    '',
  ])('経路の無い識別子 %p は実行しない', (key) => {
    expect(resolveCandidate(key)).toBeNull();
  });

  it('候補識別子の全角・合字・無効な経路を拒否する', () => {
    const lookalikes = [
      'ｃｏｄｅｘ:gpt-a',
      'codex：gpt-a',
      'codex:ｇｐｔ-a',
      'codex:gpt-ﬁve',
      'CODEX:gpt-a',
    ];
    expect(lookalikes.map(resolveCandidate)).toEqual(lookalikes.map(() => null));
  });
});

describe('実装と別の会社', () => {
  it('実装した会社の候補と、実装の会社が分からないときは走らせない', () => {
    expect(isIndependentOfImplementers('openai', new Set(['anthropic']))).toBe(true);
    expect(isIndependentOfImplementers('anthropic', new Set(['anthropic']))).toBe(false);
    expect(isIndependentOfImplementers('openai', new Set(['anthropic', 'openai']))).toBe(false);
    expect(isIndependentOfImplementers('openai', null)).toBe(false);
  });

  it('差分に関わったすべての実装の実行の会社を返す', async () => {
    runs = [{ modelName: 'claude-opus-5-5' }, { modelName: 'gpt-6.1-sol' }];
    expect(await loadImplementerVendors(1)).toEqual(new Set(['anthropic', 'openai']));
  });

  it.each([
    ['実行の記録が無い', []],
    ['モデルを報告しない実行がある', [{ modelName: 'claude-opus-5-5' }, { modelName: null }]],
    ['会社が分からないモデルがある', [{ modelName: 'mystery-model' }]],
  ])('%sときは分からない扱い', async (_label, rows) => {
    runs = rows;
    expect(await loadImplementerVendors(1)).toBeNull();
  });

  it('実行の記録が読めないときは分からない扱い', async () => {
    runsError = new Error('db down');
    expect(await loadImplementerVendors(1)).toBeNull();
  });
});

describe('CI ゲートへの登録', () => {
  const read = (name: string) =>
    readFileSync(join(import.meta.dir, '../../../../scripts', name), 'utf8');

  it('分割前の有効パスと順序を保持して候補3件を登録する', () => {
    const manifest = read('ci-gate-tests.txt');
    const entries = parseGateManifest(manifest);
    expect(new Set(entries).size).toBe(entries.length);
    const seat = 'services/agents/verification/light-seat/light-seat-run.test.ts';
    const own = 'services/agents/verification/candidate-shadow/candidate-shadow-';
    expect(entries.slice(entries.indexOf(seat) + 1).slice(0, 3)).toEqual(
      ['policy', 'ledger', 'run'].map((n) => `${own}${n}.test.ts`),
    );
    // The history lives beside the list, so the list itself stays short.
    expect(manifest).toContain('ci-gate-tests-notes.md');
    expect(read('ci-gate-tests-notes.md')).toContain('services/');
  });
});

describe('isSafeToSend', () => {
  const MAX = 512 * 1024;
  const secret = `ghp_${'a'.repeat(36)}`;

  it('isSafeToSend: 空の入力は true', async () => {
    expect(await isSafeToSend([], '')).toBe(true);
  });
  it('isSafeToSend: 秘密のパス名は false', async () => {
    expect(await isSafeToSend(['.env'], 'ok')).toBe(false);
  });
  it('isSafeToSend: リネーム表記の右側も検査する', async () => {
    expect(await isSafeToSend(['a.ts => .env'], 'ok')).toBe(false);
  });
  it('isSafeToSend: .env.example は true', async () => {
    expect(await isSafeToSend(['.env.example'], 'ok')).toBe(true);
  });
  it('isSafeToSend: 本文の秘密の形は false', async () => {
    expect(await isSafeToSend(['a.ts'], `x ${secret}`)).toBe(false);
  });
  it('isSafeToSend: 上限ちょうどは true', async () => {
    expect(await isSafeToSend(['a.ts'], 'a'.repeat(MAX))).toBe(true);
  });
  it('isSafeToSend: 上限超過は false', async () => {
    expect(await isSafeToSend(['a.ts'], 'a'.repeat(MAX + 1))).toBe(false);
  });
  it('isSafeToSend: scanForSecrets 経由と同じ結果', async () => {
    const { scanForSecrets } = await import('../check-catalog/presave-scan');
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const cases: Array<[string[], string]> = [
      [['.env'], 'ok'],
      [['a.ts'], secret],
      [['a.ts'], 'ok'],
    ];
    for (const [names, body] of cases) {
      const dir = await mkdtemp(join(tmpdir(), 'rapitas-equiv-'));
      try {
        await writeFile(join(dir, 'input.txt'), body, 'utf8');
        const viaFile =
          (await scanForSecrets(dir, names)).length === 0 &&
          (await scanForSecrets(dir, ['input.txt'])).length === 0;
        expect(await isSafeToSend(names, body)).toBe(viaFile);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
  it('isSafeToSend: 一時ファイルを作らない', async () => {
    const keys = ['TMPDIR', 'TEMP', 'TMP'] as const;
    const saved = keys.map((k) => process.env[k]);
    const missing = join(import.meta.dir, '__no_such_tmp_dir__');
    try {
      for (const k of keys) process.env[k] = missing;
      expect(await isSafeToSend(['a.ts'], 'ok')).toBe(true);
    } finally {
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  });
});
