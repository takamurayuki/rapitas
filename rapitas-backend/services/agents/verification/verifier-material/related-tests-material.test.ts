/**
 * related-tests-material テスト
 *
 * 名指しファイルを import するテストだけが、パスで一覧に載ることを確かめる。
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as material from './related-tests-material';
import {
  MAX_RELATED_TESTS_CHARS,
  MAX_TEST_FILES_PER_TARGET,
  importsTarget,
  loadImportScanner,
  renderRelatedTests,
  type ImportScanner,
  type RelatedTestsDeps,
} from './related-tests-material';
const scan = loadImportScanner() as ImportScanner;
const imports = (t: string, src: string, target: string, listed?: Set<string>) =>
  importsTarget(t, src, target, listed, scan);

const TARGET = 'services/plan-auto-approve.ts';

function deps(files: Record<string, string>, grep?: (args: string[]) => Promise<string>) {
  const d: RelatedTestsDeps = {
    listed: new Set(Object.keys(files)),
    git: grep ? (args) => grep(args) : async () => `${Object.keys(files).join('\0')}\0`,
    read: async (rel) =>
      rel in files ? { lines: files[rel]!.split('\n') } : { refused: 'を読めません' },
  };
  return d;
}

describe('解析器の読み込み方', () => {
  it('scan-imports.cjs の2関数を静的 import で使う', () => {
    const source = readFileSync(new URL('./related-tests-material.ts', import.meta.url), 'utf8');
    expect(source).toMatch(
      /^import\s*\{\s*extractImports,\s*resolveSpecifier,?\s*\}\s*from\s*'[^']*scripts\/import-graph\/scan-imports\.cjs';/m,
    );
    expect(scan.extractImports(source).map((i) => i.spec)).not.toContain('node:module');
  });
});

describe('import の書き方の違いを解決する', () => {
  const t = 'services/x.test.ts';
  it.each([
    ["import { a } from './plan-auto-approve';"],
    ["import { a } from './plan-auto-approve.js';"],
    ["import { a } from './plan-auto-approve.ts';"],
    ["const m = await import('./plan-auto-approve');"],
    ["const m = require('./plan-auto-approve');"],
    ["import './plan-auto-approve';"],
  ])('%s', (src) => {
    expect(imports(t, src, TARGET)).toBe(true);
  });

  it('親ディレクトリや index も解決する', () => {
    expect(imports('services/a/x.test.ts', "import a from '../plan-auto-approve';", TARGET)).toBe(
      true,
    );
    expect(imports('x.test.ts', "import a from './dir';", 'dir/index.ts')).toBe(true);
  });

  it('コメントやテンプレートの中の import は除外する', () => {
    expect(imports(t, "// import { a } from './plan-auto-approve';", TARGET)).toBe(false);
    expect(imports(t, "/* import a from './plan-auto-approve' */", TARGET)).toBe(false);
    expect(imports(t, "const s = `import a from './plan-auto-approve'`;", TARGET)).toBe(false);
  });

  it('名前だけ一致するテストは除外する', () => {
    expect(imports(t, "const s = 'plan-auto-approve';", TARGET)).toBe(false);
    expect(imports(t, "import a from './plan-auto-approve-other';", TARGET)).toBe(false);
    expect(imports(t, "import a from '../other/plan-auto-approve';", TARGET)).toBe(false);
    expect(imports(t, "mock.module('./plan-auto-approve', () => ({}));", TARGET)).toBe(false);
  });
});

describe('importsTarget: 拡張子と index の解決', () => {
  const t = 'src/x.test.ts';
  const listed = (...files: string[]) => new Set(files);
  it.each([
    ["import './foo.tsx';", 'src/foo.ts'],
    ["import './foo.cts';", 'src/foo.mts'],
    ["import './foo.ts';", 'src/foo.tsx'],
  ])('別ファイルを指す %s は %s ではない', (src, target) => {
    expect(imports(t, src, target)).toBe(false);
  });

  it('dir.ts と dir/index.ts が両方あれば ./dir は dir.ts を指す', () => {
    const files = listed('src/dir.ts', 'src/dir/index.ts');
    expect(imports(t, "import './dir';", 'src/dir/index.ts', files)).toBe(false);
    expect(imports(t, "import './dir';", 'src/dir.ts', files)).toBe(true);
    expect(imports(t, "import './dir/index';", 'src/dir/index.ts', files)).toBe(true);
  });

  it('dir/index.ts だけなら ./dir も ./index も同じ対象になる', () => {
    const files = listed('src/dir/index.ts');
    expect(imports(t, "import './dir';", 'src/dir/index.ts', files)).toBe(true);
    expect(imports('src/dir/l.test.ts', "import './index';", 'src/dir/index.ts', files)).toBe(true);
  });

  it('.js 指定は同名の .ts を指す', () => {
    expect(imports(t, "import './foo.js';", 'src/foo.ts')).toBe(true);
  });
});

describe('renderRelatedTests', () => {
  it('import するテストだけをパスで渡し、test 名は載せない', async () => {
    const files = {
      'services/a.test.ts':
        "import { f } from './plan-auto-approve';\nit('NAME_NOT_SHOWN', () => {});",
      'services/b.test.ts': "const s = 'plan-auto-approve';\nit('無関係', () => {});",
    };
    const { section } = await renderRelatedTests('/r', [TARGET], deps(files));
    expect(section).toContain('services/a.test.ts');
    expect(section).not.toContain('services/b.test.ts');
    expect(section).not.toContain('NAME_NOT_SHOWN');
  });

  it('ディレクトリ import のテストを index の名指しから見つける', async () => {
    const files = { 'src/d.test.ts': "import { d } from './dir';" };
    const grepArgs: string[][] = [];
    const { section } = await renderRelatedTests(
      '/r',
      ['src/dir/index.ts'],
      deps(files, async (a) => {
        grepArgs.push(a);
        return 'src/d.test.ts\0';
      }),
    );
    expect(section).toContain('src/d.test.ts');
    expect(grepArgs[0]).toContain('dir');
  });

  it('該当テスト 0 件を明示する', async () => {
    const { section } = await renderRelatedTests(
      '/r',
      [TARGET],
      deps({}, async () => ''),
    );
    expect(section).toContain('該当なし（調査済み');
  });

  it('名指しファイルが無くても失敗しない', async () => {
    expect(await renderRelatedTests('/r', [], deps({}))).toEqual({ section: '', notes: [] });
  });

  it('名指しがテストなら、それを import する別のテストを渡し、自分自身は含めない', async () => {
    const files = {
      'services/a.test.ts': "it('A_SELF', () => {});",
      'services/b.test.ts': "import './a.test';",
      'services/c.spec.ts': "import { x } from './shared.spec';",
      'services/shared.spec.ts': 'export const x = 1;',
    };
    const a = await renderRelatedTests('/r', ['services/a.test.ts'], deps(files));
    expect(a.section).toContain('services/b.test.ts');
    expect(a.section).not.toContain('  - services/a.test.ts');
    const shared = await renderRelatedTests('/r', ['services/shared.spec.ts'], deps(files));
    expect(shared.section).toContain('services/c.spec.ts');
  });

  it.each([
    ['code 128', { code: 128 }],
    ['時間切れ', { killed: true, signal: 'SIGTERM' }],
  ])('git の失敗（%s）を注記に吸収し、「無い」とは言わない', async (_n, extra) => {
    const failing = deps({}, async () => {
      throw Object.assign(new Error('boom'), extra);
    });
    const { section, notes } = await renderRelatedTests('/r', [TARGET], failing);
    expect(notes.join()).toContain('検索に失敗しました');
    expect(section).toContain('調査を完了できませんでした');
    expect(section).not.toContain('該当なし');
  });

  it('秘密情報を含むテストは読まない', async () => {
    const d = deps({ 'services/a.test.ts': "import './plan-auto-approve';" });
    d.read = async () => ({ refused: 'は秘密情報らしい文字列を含むため本文を渡しません' });
    const { section, notes } = await renderRelatedTests('/r', [TARGET], d);
    expect(notes.join()).toContain('秘密情報');
    expect(section).toContain('調査を完了できませんでした');
    expect(section).not.toContain('該当なし');
  });

  it('上限ちょうどなら省略せず、超過分は件数を注記する', async () => {
    const make = (n: number) => {
      const files: Record<string, string> = {};
      for (let i = 0; i < n; i++) {
        files[`services/t${String(i).padStart(2, '0')}.test.ts`] = "import './plan-auto-approve';";
      }
      return files;
    };
    const exact = await renderRelatedTests('/r', [TARGET], deps(make(MAX_TEST_FILES_PER_TARGET)));
    expect(exact.section).not.toContain('省略');
    const over = await renderRelatedTests(
      '/r',
      [TARGET],
      deps(make(MAX_TEST_FILES_PER_TARGET + 2)),
    );
    expect(over.section).toContain('テストファイルはほかに 2 件、省略');
  });

  it('総文字数の上限を超えたら打ち切りを注記する', async () => {
    const targets = Array.from({ length: 80 }, (_, i) => `services/${'x'.repeat(100)}${i}.ts`);
    const { section } = await renderRelatedTests(
      '/r',
      targets,
      deps({}, async () => ''),
    );
    expect(section).toContain(`文字数の上限 ${MAX_RELATED_TESTS_CHARS} を超えたため`);
  });

  it('Windows 区切りを正規化する', async () => {
    const files = { 'services/a.test.ts': "import './plan-auto-approve';" };
    const { section } = await renderRelatedTests(
      '/r',
      ['services\\plan-auto-approve.ts'],
      deps(files, async () => 'services\\a.test.ts\0'),
    );
    expect(section).toContain('services/a.test.ts');
  });

  it('scanner を読み込めないと関連テスト0件と注記1行になる', async () => {
    const d = {
      ...deps({ 'services/a.test.ts': "import './plan-auto-approve';" }),
      loadScanner: () => null,
    };
    const { section } = await renderRelatedTests('/r', [TARGET], d);
    expect(section).toContain('import 解析器を読み込めないため');
    expect(section).not.toContain('services/a.test.ts');
  });

  it('縮退時は調査済みと書かない', async () => {
    const d = { ...deps({}), loadScanner: () => null };
    const { section } = await renderRelatedTests('/r', [TARGET], d);
    expect(section).not.toContain('調査済み');
    expect(section).not.toContain('該当なし');
  });

  it('解析器が無いと loadImportScanner が null を返す', async () => {
    material.setImportScannerForTest(null);
    try {
      expect(loadImportScanner()).toBeNull();
      const d = deps({ 'services/a.test.ts': "import './plan-auto-approve';" });
      const { section, notes } = await renderRelatedTests('/r', [TARGET], d);
      expect(section.split('\n')).toHaveLength(2);
      expect(section).toContain('import 解析器を読み込めないため');
      expect(notes).toEqual([]);
    } finally {
      material.setImportScannerForTest(undefined);
    }
  });

  it('形が不正な scanner は読込失敗として扱う', () => {
    // extractImports / resolveSpecifier が両方とも関数でなければ使わない
    for (const broken of [
      { name: 'not-a-scanner' },
      { extractImports: () => [] },
      { resolveSpecifier: () => null },
    ]) {
      material.setImportScannerForTest(broken);
      try {
        expect(loadImportScanner()).toBeNull();
      } finally {
        material.setImportScannerForTest(undefined);
      }
    }
    expect(typeof loadImportScanner()?.extractImports).toBe('function');
  });

  it('実読込の scanner で import するテストのパスが載る', async () => {
    const d = deps({ 'services/a.test.ts': "import './plan-auto-approve';" });
    const { section } = await renderRelatedTests('/r', [TARGET], d);
    expect(section).toContain('services/a.test.ts');
  });

  describe('index ファイルを名前なしの指定子で import するテスト', () => {
    const INDEX = 'src/dir/index.ts';
    const cases: [string, string][] = [
      ['src/dir/local.test.ts', "import './';"],
      ['src/dir/local.test.ts', "import '.';"],
      ['src/dir/sub/local.test.ts', "import '../';"],
      ['src/dir/sub/local.test.ts', "import '..';"],
      ['src/dir/sub/deep/local.test.ts', "import '../../';"],
    ];
    it.each(cases)('%s の %s を一覧に含める', async (test, body) => {
      // git grep は dir / index という語を含まない本文を返さない
      const d = deps({ [test]: body, [INDEX]: 'export const d = 1;' }, async () => '');
      const { section } = await renderRelatedTests('/r', [INDEX], d);
      expect(section).toContain(test);
      expect(section).not.toContain('該当なし');
    });

    it('同じディレクトリでも import しないテストと、外のテストは含めない', async () => {
      const files = {
        'src/dir/unrelated.test.ts': "import './other';",
        'src/outside.test.ts': "import './';",
        [INDEX]: 'export const d = 1;',
      };
      const { section } = await renderRelatedTests(
        '/r',
        [INDEX],
        deps(files, async () => ''),
      );
      expect(section).not.toContain('unrelated.test.ts');
      expect(section).not.toContain('outside.test.ts');
      expect(section).toContain('該当なし');
    });
  });

  it('名指しが30件でも git の検索は1回で、同じテストは1回だけ読む', async () => {
    const targets = Array.from({ length: 30 }, (_, n) => `many/f${n}.ts`);
    const files: Record<string, string> = {
      'many/shared.test.ts': targets.map((_, n) => `import './f${n}';`).join('\n'),
    };
    let gitCalls = 0;
    let reads = 0;
    const d = deps(files, async () => {
      gitCalls++;
      return 'many/shared.test.ts\0';
    });
    const read = d.read;
    d.read = async (rel) => {
      reads++;
      return read(rel);
    };
    const { section } = await renderRelatedTests('/r', targets, d);
    expect(gitCalls).toBe(1);
    expect(reads).toBe(1);
    expect(section.match(/many\/shared\.test\.ts/g)?.length).toBe(30);
  });
});
