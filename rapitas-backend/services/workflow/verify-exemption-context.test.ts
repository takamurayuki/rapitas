/**
 * verify-exemption-context.test
 *
 * Task 1729: whether a check is required comes from the target repository's
 * .github/quality-gates.json, read through the real loader into validateVerify.
 * Only the database boundary is replaced.
 */
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as gateDefinition from './quality-gates-definition';

interface StoredEvent {
  eventType: string;
  correlationId?: string;
  payload: string;
  createdAt: Date;
}

let events: StoredEvent[] = [];
let task: Record<string, unknown> | null = null;
let taskError: Error | null = null;

mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findUnique: async () => {
        if (taskError) throw taskError;
        return task;
      },
    },
    timelineEvent: {
      create: async ({ data }: { data: Omit<StoredEvent, 'createdAt'> }) => {
        events.push({ ...data, createdAt: new Date() });
        return data;
      },
      findMany: async () => [...events].reverse(),
      count: async () => events.length,
    },
  },
}));

const { loadVerifyExemptionContext } = await import('./verify-exemption-context');
const { loadMeasuredVerification } = await import('./verify-claim-loader');
const { recordJobStart, recordJobFinish } = await import('./verification-job-store');
const { validateVerify } = await import('./phase-output-validator');

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const temp = mkdtempSync(join(tmpdir(), 'rapitas-exemption-'));
const originalOverride = process.env.RAPITAS_AUTOMERGE_CHECKS;

afterAll(() => {
  rmSync(temp, { recursive: true, force: true });
  if (originalOverride === undefined) delete process.env.RAPITAS_AUTOMERGE_CHECKS;
  else process.env.RAPITAS_AUTOMERGE_CHECKS = originalOverride;
});

/** A repository directory holding the given gates file body. */
function repo(name: string, body: string | null): string {
  const dir = join(temp, name);
  mkdirSync(join(dir, '.github'), { recursive: true });
  if (body !== null) writeFileSync(join(dir, '.github', 'quality-gates.json'), body);
  return dir;
}

const gates = (mode: string) =>
  JSON.stringify({
    checks: [
      { name: 'Anchor', job: 'anchor', mode: 'required' },
      { name: 'Nightly Scan', job: 'nightly', mode },
    ],
  });

const taskIn = (workingDirectory: string | null, themeDir: string | null = null) => ({
  workingDirectory,
  theme: themeDir ? { workingDirectory: themeDir } : null,
  acceptanceCriteria: JSON.stringify(['一覧が読めないときは全部を数える']),
  description: null,
});

const REPORT = `# 検証レポート
## 検証結果サマリ
全体判定: ⚠️ 一部失敗
## テスト結果
| Nightly Scan | ❌ | develop でも失敗 |
## チェックリスト
- 実装済み

\`\`\`json:verify-claim
{"version":1,"overall":"failure","runId":"r1","sha":"abc","tests":{"ran":true,"failed":0,"passed":3}}
\`\`\`
`;

async function verdict(report = REPORT) {
  return validateVerify(report, undefined, await loadMeasuredVerification(5, report));
}

beforeEach(async () => {
  events = [];
  taskError = null;
  task = null;
  delete process.env.RAPITAS_AUTOMERGE_CHECKS;
  await recordJobStart(5, 'r1', 'f', { operation: 'op', worktreePath: '/w', revision: 'abc' });
  await recordJobFinish(5, 'r1', {
    status: 'completed',
    ok: true,
    unverifiable: false,
    checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 3, details: '' }],
  });
});

describe('実際の一覧の読み取り', () => {
  for (const reportedName of [
    'zizmor',
    'osv-scanner',
    'security / zizmor',
    'security / osv-scanner',
  ]) {
    test.each([
      ['advisory', '', true],
      ['required', '', false],
      ['conditional', '', false],
      ['advisory', 'Security checks', false],
      ['advisory', 'security', false],
      ['advisory', 'zizmor', !reportedName.includes('zizmor')],
    ] as const)(
      `${reportedName}: 表示名と job が異なる親 mode=%s override=%s`,
      async (mode, override, ok) => {
        task = taskIn(
          repo(
            'security-display-name',
            JSON.stringify({
              checks: [
                { name: 'Anchor', job: 'anchor', mode: 'required' },
                { name: 'Security checks', job: 'security', mode },
              ],
            }),
          ),
        );
        process.env.RAPITAS_AUTOMERGE_CHECKS = override;
        const report = REPORT.replace('Nightly Scan', reportedName).replace(
          'develop でも失敗',
          '指摘あり',
        );
        expect((await verdict(report)).ok).toBe(ok);
        expect((await verdict(report)).ok).toBe(ok);
      },
    );
  }

  test.each(['security', ' SECURITY ', 'ｓｅｃｕｒｉｔｙ'])(
    '親の必須指定 %s は子にも伝わる',
    async (override) => {
      task = taskIn(REPO_ROOT);
      process.env.RAPITAS_AUTOMERGE_CHECKS = override;
      for (const name of ['zizmor', 'osv-scanner', 'security / zizmor', 'security / osv-scanner']) {
        expect((await verdict(REPORT.replace('Nightly Scan', name))).ok).toBe(false);
      }
      const context = await loadVerifyExemptionContext(5);
      expect(context?.requiredNames).toContain('zizmor');
      expect(context?.requiredNames).toContain('osv-scanner');
      expect(context?.nonRequiredNames).not.toContain('security');
      expect(context?.nonRequiredNames).not.toContain('zizmor');
      expect(context?.nonRequiredNames).not.toContain('osv-scanner');
    },
  );

  test.each(['required', 'conditional'])(
    '一覧の親が %s なら明示によっても子を免除しない',
    async (mode) => {
      task = taskIn(
        repo(
          `security-${mode}`,
          JSON.stringify({ checks: [{ name: 'security', job: 'security', mode }] }),
        ),
      );
      for (const name of ['zizmor', 'osv-scanner']) {
        const report = REPORT.replace('Nightly Scan', name).replace(
          'develop でも失敗',
          '必須でない',
        );
        expect((await verdict(report)).ok).toBe(false);
      }
    },
  );

  /** An advisory caller, optionally with one child promoted to required. */
  const childGates = (promoted: string | null) =>
    JSON.stringify({
      checks: [
        { name: 'Anchor', job: 'anchor', mode: 'required' },
        { name: 'security', job: 'security', mode: 'advisory' },
        ...(promoted
          ? [{ name: `security / ${promoted}`, job: 'security', mode: 'required' }]
          : []),
      ],
    });
  const rowVerdict = async (name: string) =>
    (await verdict(REPORT.replace('Nightly Scan', name))).ok;

  test('子だけの必須指定は他の子を必須化せず、再読み取りで解除される', async () => {
    task = taskIn(repo('child-override', childGates(null)));
    process.env.RAPITAS_AUTOMERGE_CHECKS = 'zizmor';
    expect(await rowVerdict('zizmor')).toBe(false);
    expect(await rowVerdict('osv-scanner')).toBe(true);
    process.env.RAPITAS_AUTOMERGE_CHECKS = 'security';
    expect(await rowVerdict('osv-scanner')).toBe(false);
    delete process.env.RAPITAS_AUTOMERGE_CHECKS;
    expect(await rowVerdict('zizmor')).toBe(true);
    expect(await rowVerdict('osv-scanner')).toBe(true);
  });

  test('必須の子は他の子を必須化しない', async () => {
    task = taskIn(repo('child-required', childGates('workflow-lint / zizmor')));
    expect(await rowVerdict('zizmor')).toBe(false);
    expect(await rowVerdict('security / workflow-lint / zizmor')).toBe(false);
    expect(await rowVerdict('osv-scanner')).toBe(true);
    expect(await rowVerdict('security / dependency-scan / osv-scanner')).toBe(true);
    const context = await loadVerifyExemptionContext(5);
    expect(context?.requiredNames).toContain('zizmor');
    expect(context?.requiredNames).not.toContain('security');
    expect(context?.requiredNames).not.toContain('osv-scanner');
    expect(context?.nonRequiredNames).not.toContain('zizmor');
    expect(context?.nonRequiredNames).toContain('osv-scanner');
  });

  test('子が必須なら裸の security の行は免除しない', async () => {
    task = taskIn(repo('bare-without-child', childGates(null)));
    expect(await rowVerdict('security')).toBe(true);
    task = taskIn(repo('bare-with-child', childGates('workflow-lint / zizmor')));
    expect(await rowVerdict('security')).toBe(false);
    expect((await loadVerifyExemptionContext(5))?.nonRequiredNames).not.toContain('security');
  });

  // [override, the child row it names]: every spelling that makes one child required.
  test.each([
    ['zizmor', 'zizmor'],
    ['osv-scanner', 'osv-scanner'],
    ['gitleaks', 'gitleaks'],
    ['actionlint', 'actionlint'],
    ['codeql', 'codeql'],
    ['ZIZMOR', 'zizmor'],
    ['ｏｓｖ－ｓｃａｎｎｅｒ', 'osv-scanner'],
    ['security / zizmor', 'zizmor'],
    ['security / workflow-lint / zizmor', 'zizmor'],
    ['security/dependency-scan/osv-scanner', 'osv-scanner'],
    ['security ／ dependency-scan ／ osv-scanner', 'osv-scanner'],
    ['workflow-lint / actionlint', 'actionlint'],
    ['Nightly Scan, zizmor', 'zizmor'],
  ])('子の override %s では裸の security の行を免除しない', async (override, child) => {
    process.env.RAPITAS_AUTOMERGE_CHECKS = override;
    for (const name of ['security', 'Security checks']) {
      task = taskIn(
        repo(
          'child-override-bare',
          JSON.stringify({
            checks: [
              { name: 'Anchor', job: 'anchor', mode: 'required' },
              { name, job: 'security', mode: 'advisory' },
            ],
          }),
        ),
      );
      expect(await rowVerdict(name)).toBe(false);
      expect(await rowVerdict(child)).toBe(false);
      expect((await loadVerifyExemptionContext(5))?.nonRequiredNames).not.toContain('security');
    }
  });

  test.each(['', 'Nightly Scan', 'src/zizmor-rules', 'my-zizmor'])(
    '子を指さない override %s では裸の security の行は免除のまま',
    async (override) => {
      task = taskIn(repo('unrelated-override', childGates(null)));
      process.env.RAPITAS_AUTOMERGE_CHECKS = override;
      expect(await rowVerdict('security')).toBe(true);
    },
  );

  const ROW = '| Nightly Scan | ❌ | develop でも失敗 |';
  const lineVerdict = async (line: string) => (await verdict(REPORT.replace(ROW, line))).ok;
  // Every way a row names the bare caller; wording must not excuse any of them.
  const BARE_CALLER_ROWS = [
    '| security | ❌ | 非必須 |',
    '| `Security` | ❌ | 無関係 |',
    '| ｓｅｃｕｒｉｔｙ | ❌ | 必須でない |',
    '| security ジョブ | ❌ | unrelated |',
    '| security (CI) | ❌ | not required |',
    '| CI security | ❌ | 既存の失敗 |',
    '| CI | security | ❌ 非必須 |',
    '- ❌ security: 非必須',
    '- ❌ security job は無関係',
    '- ❌ security failed (unrelated)',
    '| security scan step | ❌ | 非必須 |',
  ];

  test.each(['zizmor', 'osv-scanner', null])(
    '子が必須なら裸の security の行は免除の文言があっても数える: override=%s',
    async (override) => {
      // null: the child is required by the repository's own gates file.
      task = taskIn(override ? repo('bare-worded', childGates(null)) : REPO_ROOT);
      if (override) process.env.RAPITAS_AUTOMERGE_CHECKS = override;
      for (const row of BARE_CALLER_ROWS) {
        expect([row, await lineVerdict(row)]).toEqual([row, false]);
      }
    },
  );

  test('裸の security の行は子が必須でなければ免除の文言で免除される', async () => {
    task = taskIn(repo('bare-optional', childGates(null)));
    for (const row of BARE_CALLER_ROWS) {
      expect([row, await lineVerdict(row)]).toEqual([row, true]);
    }
  });

  test.each([
    '| security / dependency-scan / osv-scanner | ❌ | 非必須 |',
    '| osv-scanner | ❌ | security の非必須検査 |',
    '| security/dependency-scan/osv-scanner | ❌ | security の参考検査 |',
    '- ❌ security / dependency-scan / osv-scanner は非必須',
    '| src/security/auth.ts の既存警告 | ❌ | 無関係 |',
    '| Full Suite (Advisory) | ❌ | security とは無関係 |',
  ])('子が必須でも別の検査の行は免除のまま: %s', async (row) => {
    task = taskIn(REPO_ROOT);
    expect(await lineVerdict(row)).toBe(true);
  });

  test('表の外の見出しにある裸の security の ❌ も隠さない', async () => {
    task = taskIn(REPO_ROOT);
    expect(await lineVerdict('| osv-scanner | ❌ | 非必須 |\n\n### security ❌')).toBe(false);
  });

  test('このリポジトリは security の3検査が必須で osv-scanner は必須でない', async () => {
    task = taskIn(REPO_ROOT);
    for (const name of [
      'security / secret-scan / gitleaks',
      'security / workflow-lint / actionlint',
      'security / workflow-lint / zizmor',
    ]) {
      expect(await rowVerdict(name)).toBe(false);
    }
    expect(await rowVerdict('security / dependency-scan / osv-scanner')).toBe(true);
  });

  test('このリポジトリの quality-gates.json で必須と必須でないを分ける', async () => {
    task = taskIn(REPO_ROOT);
    const context = await loadVerifyExemptionContext(5);
    expect(context?.requiredNames).toContain('Test Backend');
    expect(context?.requiredNames).toContain('test-backend');
    expect(context?.requiredNames).not.toContain('Full Suite (Advisory)');
    expect(context?.nonRequiredNames).toContain('Full Suite (Advisory)');
    expect(context?.requiredNames).toContain('zizmor');
    expect(context?.nonRequiredNames).not.toContain('zizmor');
    expect(context?.nonRequiredNames).toContain('osv-scanner');
    expect(context?.nonRequiredNames).not.toContain('Test Backend');
  });

  test.each([
    ['advisory', true],
    ['required', false],
    ['conditional', false],
  ])('mode=%s なら判定は ok=%p', async (mode, ok) => {
    task = taskIn(repo(`mode-${mode}`, gates(mode)));
    expect((await verdict()).ok).toBe(ok);
  });

  test('タスクの指定がテーマより優先される', async () => {
    task = taskIn(repo('own', gates('required')), repo('theme', gates('advisory')));
    expect((await verdict()).ok).toBe(false);
    task = taskIn(null, repo('theme', gates('advisory')));
    expect((await verdict()).ok).toBe(true);
  });

  test('RAPITAS_AUTOMERGE_CHECKS は必須を増やす', async () => {
    task = taskIn(repo('override', gates('advisory')));
    process.env.RAPITAS_AUTOMERGE_CHECKS = 'Nightly Scan';
    expect((await verdict()).ok).toBe(false);
  });
});

describe('読めないときは全部を数える', () => {
  test.each([
    ['advisory', 'required'],
    ['required', 'advisory'],
  ])('読み取り中に %s から %s へ変わった一覧は免除に使わない', async (before, after) => {
    const dir = repo(`changed-${before}`, gates(before));
    task = taskIn(dir);
    const readBlocking = gateDefinition.loadQualityGateBlockingChecks;
    const reader = spyOn(gateDefinition, 'loadQualityGateBlockingChecks').mockImplementation(
      (file) => {
        const result = readBlocking(file);
        writeFileSync(join(dir, '.github', 'quality-gates.json'), gates(after));
        return result;
      },
    );
    try {
      expect(await loadVerifyExemptionContext(5)).toBeUndefined();
      writeFileSync(join(dir, '.github', 'quality-gates.json'), gates(before));
      expect((await verdict()).ok).toBe(false);
    } finally {
      reader.mockRestore();
    }
  });

  test.each([
    ['ファイル無し', () => taskIn(repo('missing', null))],
    ['壊れた JSON', () => taskIn(repo('broken', '{oops'))],
    ['必須の項目が無い一覧', () => taskIn(repo('empty', '{"checks":[]}'))],
    ['場所無し', () => taskIn(null)],
    ['相対パス', () => taskIn('.')],
    ['完了条件が0件', () => ({ ...taskIn(REPO_ROOT), acceptanceCriteria: null })],
    ['タスク無し', () => null],
  ])('%s', async (_name, make) => {
    task = make();
    expect(await loadVerifyExemptionContext(5)).toBeUndefined();
    expect((await verdict()).ok).toBe(false);
  });

  test('DB の例外', async () => {
    taskError = new Error('db down');
    expect(await loadVerifyExemptionContext(5)).toBeUndefined();
    expect((await verdict()).summary).toContain('claims failure');
  });
});
