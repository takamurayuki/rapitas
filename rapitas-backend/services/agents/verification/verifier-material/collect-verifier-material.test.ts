/**
 * collect-verifier-material テスト
 *
 * 一時 git リポジトリから材料を集め、検証席の入力（buildVerifierPrompt）に
 * 届くことと、読めない・渡さない場合が入力に明記されることを確かめる。
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildVerifierPrompt } from '../verifier-seat';
import type { ReviewFinding } from '../review-findings';
import { fakeGithubToken } from '../check-catalog/catalog-repo.fixture';
import { collectVerifierMaterial, type MaterialDeps } from './collect-verifier-material';

let repo: string;
let outside: string;

const put = (root: string, rel: string, body: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const filler = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `// ${tag} filler ${i} ${'-'.repeat(60)}`).join('\n');
const finding = (summary: string, evidence?: string): ReviewFinding => ({
  severity: 'blocker',
  summary,
  evidence,
  gating: true,
});
const collect = (
  disputed: ReviewFinding[],
  extra: { changedFiles?: string[]; worktreePath?: string } = {},
  deps?: MaterialDeps,
) => collectVerifierMaterial({ worktreePath: repo, disputed, ...extra }, deps);

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'verifier-material-'));
  outside = mkdtempSync(join(tmpdir(), 'verifier-material-out-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  put(
    repo,
    'src/report.ts',
    [
      filler(150, 'head'),
      'export function resolveReportVerdict(x: number) {',
      ...Array.from({ length: 60 }, (_, i) => `  x += ${i};`),
      '  return x > 0 ? "REPORT_TAIL_MARK" : "no";',
      '}',
      filler(150, 'tail'),
    ].join('\n'),
  );
  put(
    repo,
    'src/queue.ts',
    `${filler(200, 'q')}\nexport function updateQueueItem() {\n  return 'QUEUE_BODY';\n}\n`,
  );
  put(repo, 'src/改行.ts', 'const a = 1;\r\nconst CRLF_MARK = 2;\r\n');
  put(repo, 'x/index.ts', 'export const X_INDEX = 1;\n');
  put(repo, 'y/index.ts', 'export const Y_INDEX = 1;\n');
  put(repo, 'z/index.ts', 'export const Z_INDEX = 1;\n');
  put(repo, 'w/index.ts', 'export const W_INDEX = 1;\n');
  put(repo, '.env.local', 'API_KEY=ENV_SECRET_MARK\n');
  put(repo, 'src/leak.ts', `export const t = '${fakeGithubToken()}'; // LEAK_MARK\n`);
  put(repo, 'src/blob.ts', 'BLOB_MARK\u0000\u0001');
  put(repo, 'src/huge.ts', `// HUGE_MARK\n${'a'.repeat(2 * 1024 * 1024)}`);
  put(outside, 'secret.ts', 'export const OUTSIDE_MARK = 1;\n');
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('検証席の入力に材料が入る', () => {
  test('差分にない関数本体の後半が検証席の入力に入る', async () => {
    const disputed = [finding('resolveReportVerdict が負数を通す', 'src/report.ts:151')];
    const material = await collect(disputed);
    const prompt = buildVerifierPrompt({
      taskTitle: 't',
      acceptanceCriteria: [],
      planContent: `## 前半\n${'a'.repeat(4000)}\n## 本番の入口\nPLAN_ENTRY_MARK`,
      diffText: '+unrelated',
      disputed,
      material,
    });
    expect(prompt).toContain('REPORT_TAIL_MARK');
    expect(prompt).toContain('src/report.ts');
    expect(prompt).toContain('PLAN_ENTRY_MARK');
  });

  test('名前だけが挙がった関数の定義を探して渡す', async () => {
    const out = await collect([finding('updateQueueItem の排他がない')]);
    expect(out).toContain('src/queue.ts');
    expect(out).toContain('QUEUE_BODY');
  });

  test('Windows 形式のパスと CRLF を扱う', async () => {
    const out = await collect([finding('壊れる', 'src\\改行.ts:2')]);
    expect(out).toContain('src/改行.ts');
    expect(out).toContain('2| const CRLF_MARK = 2;');
    expect(out).not.toContain('\r');
  });

  test('2つの指摘が同じ箇所を指すと、抜粋は1件で両方の番号が付く', async () => {
    const out = await collect([
      finding('壊れる', 'src/report.ts:151'),
      finding('resolveReportVerdict も同じ'),
    ]);
    expect(out.match(/#### src\/report\.ts/g)).toHaveLength(1);
    expect(out).toContain('（指摘 1, 2）');
    expect(out.match(/REPORT_TAIL_MARK/g)).toHaveLength(1);
  });

  test('参照のない指摘と空の計画を明記する', async () => {
    const disputed = [finding('境界値が未処理')];
    const material = await collect(disputed);
    expect(material).toContain('指摘1');
    expect(material).toContain('参照がありません');
    const prompt = buildVerifierPrompt({
      taskTitle: 't',
      acceptanceCriteria: [],
      planContent: '',
      diffText: '',
      disputed,
      material,
    });
    expect(prompt).toContain('(計画なし)');
  });
});

describe('上限と不在の明記', () => {
  test('材料が上限を超えると切り詰めて省略を書く', async () => {
    const body = (tag: string) => `export function ${tag}() {\n${'  step();\n'.repeat(3000)}}\n`;
    put(repo, 'big/one.ts', body('bigOne'));
    put(repo, 'big/two.ts', body('bigTwo'));
    put(repo, 'big/three.ts', body('bigThree'));
    const out = await collect([finding('bigOne と bigTwo と bigThree')]);
    expect(out).toContain('は文字数制限で表示していません');
    expect(out).toContain('big/three.ts');
    // Headers and omission markers count against the code limit too.
    expect(out.length).toBeLessThanOrEqual(40_000);
  });

  test('非常に長い名前の指摘でも、注記は件数と長さで抑える', async () => {
    const long = `fn${'A'.repeat(5000)}`;
    const out = await collect([finding(`${long} が壊れる`, `${'d/'.repeat(3000)}none.ts`)]);
    expect(out).toContain('指摘1');
    expect(out.length).toBeLessThan(1000);
  });

  test('同名の定義が複数あると最大3件と注記を出し、変更ファイルを優先する', async () => {
    for (const dir of ['d1', 'd2', 'd3', 'd4']) {
      put(repo, `${dir}/same.ts`, `export function sharedName() {\n  return '${dir}_BODY';\n}\n`);
    }
    const out = await collect([finding('sharedName が壊れる')]);
    expect(out).toContain('sharedName の定義は候補が4件');
    expect(out.match(/d\d_BODY/g)).toHaveLength(3);
    const preferred = await collect([finding('sharedName が壊れる')], {
      changedFiles: ['d4/same.ts'],
    });
    expect(preferred.match(/d\d_BODY/g)).toEqual(['d4_BODY']);
    expect(preferred).not.toContain('候補が');
  });

  test('件数超過でも各指摘の材料が残る', async () => {
    const files: string[] = [];
    for (let i = 0; i < 30; i++) {
      put(repo, `many/f${i}.ts`, `export const MANY_${i}_MARK = 1;\n`);
      files.push(`many/f${i}.ts`);
    }
    const out = await collect([
      finding('一つ目', files.slice(0, 28).join(' ')),
      finding('二つ目', files.slice(28).join(' ')),
    ]);
    expect(out).toContain('MANY_0_MARK');
    expect(out).toContain('MANY_28_MARK');
    expect(out).toContain('抜粋の上限 24 件を超えたため 6 件を省きました');
  });

  test('存在しないファイルは存在しないと書く', async () => {
    const out = await collect([finding('壊れる', 'src/none.ts:3 と src/gone.ts')], {
      changedFiles: ['src/gone.ts'],
    });
    expect(out).toMatch(/src\/none\.ts は存在しない/);
    expect(out).toMatch(/src\/gone\.ts は存在しない.*この差分で削除または移動/);
  });

  test('定義がない名前は見つからないと書く', async () => {
    const out = await collect([finding('noSuchFunctionAnywhere が呼ばれない')]);
    expect(out).toContain('noSuchFunctionAnywhere の定義が見つかりません');
    expect(out).not.toContain('失敗');
  });

  test('複数候補は最大3件と注記を出す', async () => {
    const out = await collect([finding('壊れる', 'index.ts')]);
    expect(out).toContain('候補が4件');
    expect(out.match(/_INDEX = 1/g)).toHaveLength(3);
    const preferred = await collect([finding('壊れる', 'index.ts')], {
      changedFiles: ['w/index.ts'],
    });
    expect(preferred).toContain('W_INDEX');
    expect(preferred).not.toContain('X_INDEX');
  });
});

describe('渡さないファイル', () => {
  test('秘密の名前とトークンを含む本文は渡さない', async () => {
    const out = await collect([finding('壊れる', '.env.local と src/leak.ts:1')]);
    expect(out).not.toContain('ENV_SECRET_MARK');
    expect(out).not.toContain('LEAK_MARK');
    expect(out).toContain('秘密情報');
  });

  test('2MB超とバイナリは本文を渡さない', async () => {
    const out = await collect([finding('壊れる', 'src/huge.ts と src/blob.ts')]);
    expect(out).not.toContain('HUGE_MARK');
    expect(out).not.toContain('BLOB_MARK');
    expect(out).toContain('2MB');
    expect(out).toContain('バイナリ');
  });

  test('2MBちょうどは読み、1バイト超は渡さない', async () => {
    const limit = 2 * 1024 * 1024;
    const body = (size: number, mark: string) => `// ${mark}\n`.padEnd(size, 'a');
    put(repo, 'edge/exact.ts', body(limit, 'EXACT_MARK'));
    put(repo, 'edge/over.ts', body(limit + 1, 'OVER_MARK'));
    const out = await collect([finding('壊れる', 'edge/exact.ts と edge/over.ts')]);
    expect(out).toContain('EXACT_MARK');
    expect(out).not.toContain('OVER_MARK');
    expect(out).toContain('edge/over.ts は2MBを超える');
  });

  test('作業ツリーの外と .. は読まない', async () => {
    const out = await collect([finding('壊れる', `../secret.ts と ${join(outside, 'secret.ts')}`)]);
    expect(out).not.toContain('OUTSIDE_MARK');
    expect(out).toContain('作業ツリーの外');
  });

  test('作業ツリー内の絶対パスは相対にして読む', async () => {
    const out = await collect([finding('壊れる', join(repo, 'x', 'index.ts'))]);
    expect(out).toContain('X_INDEX');
  });

  test('ツリー外を指すリンクは渡さない', async () => {
    symlinkSync(outside, join(repo, 'link'), 'junction');
    const out = await collect(
      [finding('壊れる', 'link/secret.ts')],
      {},
      {
        git: async () => 'link/secret.ts\0',
      },
    );
    expect(out).not.toContain('OUTSIDE_MARK');
    expect(out).toContain('作業ツリーの外');
  });
});

describe('失敗と割り込み', () => {
  test('git が失敗しても入力に理由が残る', async () => {
    const out = await collect(
      [finding('壊れる', 'src/report.ts')],
      {},
      {
        git: async () => {
          throw new Error('GIT_BROKEN');
        },
      },
    );
    expect(out).toContain('指摘1');
    expect(out).toContain('GIT_BROKEN');
  });

  test('定義の検索だけが失敗しても挙げられたファイルは渡す', async () => {
    const out = await collect(
      [finding('X_INDEX が壊れる', 'x/index.ts')],
      {},
      {
        git: async (args) => {
          if (args[0] === 'grep') throw Object.assign(new Error('GREP_BROKEN'), { code: 2 });
          return 'x/index.ts\0';
        },
      },
    );
    expect(out).toContain('export const X_INDEX = 1;');
    expect(out).toContain('定義の検索に失敗');
  });

  test('作業ツリーがなくても例外を投げない', async () => {
    const disputed = [finding('壊れる', 'src/a.ts')];
    const gone = await collect(disputed, { worktreePath: join(repo, 'no-such-dir') });
    expect(gone).toContain('収集に失敗');
    const none = await collectVerifierMaterial({ disputed });
    expect(none).toContain('作業ツリーの指定がない');
  });

  test('実パス確認の後に差し替わっても、掲載する本文は秘密検査を通る', async () => {
    put(repo, 'race/swap.ts', 'export const BEFORE_SWAP = 1;\n');
    const out = await collect(
      [finding('壊れる', 'race/swap.ts')],
      {},
      {
        // Runs between the realpath check and the open.
        openFile: async (path, flags) => {
          writeFileSync(path, `export const t = '${fakeGithubToken()}'; // SWAPPED_MARK\n`);
          return open(path, flags);
        },
      },
    );
    expect(out).not.toContain('SWAPPED_MARK');
    expect(out).toContain('秘密情報らしい文字列');
  });

  test('大きさの確認の後に伸びたファイルは本文を渡さない', async () => {
    put(repo, 'race/grow.ts', '// GROW_MARK\n');
    const out = await collect(
      [finding('壊れる', 'race/grow.ts')],
      {},
      {
        openFile: async (path, flags) => {
          const handle = await open(path, flags);
          const stat = handle.stat.bind(handle);
          handle.stat = (async () => {
            const info = await stat();
            appendFileSync(path, 'a'.repeat(2 * 1024 * 1024));
            return info;
          }) as typeof handle.stat;
          return handle;
        },
      },
    );
    expect(out).not.toContain('GROW_MARK');
    expect(out).toContain('race/grow.ts は2MBを超える');
  });

  test('一覧の後に消えたファイルは読めないと書く', async () => {
    const out = await collect(
      [finding('壊れる', 'src/vanished.ts')],
      {},
      {
        git: async () => 'src/vanished.ts\0',
      },
    );
    expect(out).toContain('src/vanished.ts を読めません');
  });

  test('定義の行は読んだ本文から求める', async () => {
    const out = await collect(
      [finding('updateQueueItem')],
      {},
      {
        git: async (args) =>
          args[0] === 'grep' ? 'src/queue.ts\u00009999\u0000stale\n' : 'src/queue.ts\0',
      },
    );
    expect(out).toContain('201| export function updateQueueItem() {');
  });
});
