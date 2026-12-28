/**
 * check-toolchain-drift ユニットテスト
 *
 * ツールチェーン固定の判定を検証する。
 *
 * このチェック自体が「走っているが何も測っていないゲート」になりうるので、
 * 捕まえるべきものを捕まえ、捕まえてはいけないものを見逃すことの両方を固定する。
 */
import { describe, test, expect } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findToolchainViolations, findUnfrozenInstalls } from './check-toolchain-drift';

const TC = { bun: '1.3.13', pnpm: '10.34.9', node: '24' };

/** Run the checker over a YAML fragment. */
function check(yaml: string) {
  return findToolchainViolations(yaml, 'w.yml', TC);
}

/** Run the lockfile checker over a YAML fragment. */
function checkFrozen(yaml: string, file = 'w.yml') {
  return findUnfrozenInstalls(yaml, file);
}

describe('捕まえるべきもの', () => {
  test('bun-version: latest', () => {
    const v = check(
      '      - uses: oven-sh/setup-bun@v2\n        with:\n          bun-version: latest\n',
    );
    expect(v).toHaveLength(1);
    expect(v[0]!.tool).toBe('bun');
    expect(v[0]!.found).toBe('latest');
  });

  test('クォート付きの古い固定版', () => {
    expect(check("          bun-version: '1.3.11'\n")).toHaveLength(1);
  });

  // tauri-build.yml はここを通さず matrix 経由で bun を渡していたため、
  // リリースビルドだけ 1.3.11 で走っていた（#1340 step 1 で発見）。
  test('matrix が宣言する bunjs_version', () => {
    const v = check("          - bunjs_version: '1.3.11'\n");
    expect(v).toHaveLength(1);
    expect(v[0]!.tool).toBe('bun');
  });

  test('メジャーだけの pnpm 指定', () => {
    const v = check('        run: npm install -g pnpm@10\n');
    expect(v).toHaveLength(1);
    expect(v[0]!.tool).toBe('pnpm');
    expect(v[0]!.found).toBe('10');
  });

  // #1340 step 1 の見落とし: この形式を読んでいなかったため、performance.yml が
  // pnpm 9 で固定されたまま「全ワークフロー一致」と報告していた。
  // 形式を知らない検査は、知らない形式について嘘をつく。
  test('pnpm/action-setup の with: version 形式', () => {
    const v = check(
      '      - name: Setup pnpm\n        uses: pnpm/action-setup@v4\n        with:\n          version: 9\n',
    );
    expect(v).toHaveLength(1);
    expect(v[0]!.tool).toBe('pnpm');
    expect(v[0]!.found).toBe('9');
  });

  test('action-setup 形式でパッチ違いも捕まえること', () => {
    const v = check(
      '        uses: pnpm/action-setup@v4\n        with:\n          version: 10.30.0\n',
    );
    expect(v).toHaveLength(1);
    expect(v[0]!.found).toBe('10.30.0');
  });

  test('action-setup と run 形式が混在していれば両方報告すること', () => {
    const v = check(
      '        uses: pnpm/action-setup@v4\n        with:\n          version: 9\n' +
        '        run: npm install -g pnpm@10\n',
    );
    expect(v).toHaveLength(2);
  });

  test('node のメジャー違い', () => {
    const v = check("          node-version: '22'\n");
    expect(v).toHaveLength(1);
    expect(v[0]!.tool).toBe('node');
  });

  test('1ファイル内の複数違反を全部報告すること', () => {
    const v = check(
      "          bun-version: latest\n        run: npm install -g pnpm@10\n          node-version: '22'\n",
    );
    expect(v).toHaveLength(3);
  });

  test('行番号を報告すること', () => {
    const v = check('# a\n# b\n          bun-version: latest\n');
    expect(v[0]!.line).toBe(3);
  });
});

describe('見逃すべきもの', () => {
  test('固定版が一致していれば違反なし', () => {
    expect(
      check(
        "          bun-version: '1.3.13'\n        run: npm install -g pnpm@10.34.9\n          node-version: '24'\n",
      ),
    ).toHaveLength(0);
  });

  test('クォート無しでも一致を認めること', () => {
    expect(check('          bun-version: 1.3.13\n')).toHaveLength(0);
  });

  // マトリクスが意図的に版を選ぶのは drift ではない。式そのものを違反に
  // すると、マトリクスを使うワークフローが永久に赤になる。
  test('${{ }} 式は判定しないこと', () => {
    expect(check('          bun-version: ${{ matrix.bunjs_version }}\n')).toHaveLength(0);
  });

  test('コメント行は判定しないこと', () => {
    expect(check('      # bun-version: latest — 以前の設定\n')).toHaveLength(0);
  });

  test('無関係な行に反応しないこと', () => {
    expect(
      check('      - name: Setup Bun\n        run: bun install --frozen-lockfile\n'),
    ).toHaveLength(0);
  });

  // action-setup 形式の判定を「version: を含む行」だけで書くと、無関係な
  // アクションの version をすべて誤検出する。だからアクション名を文脈に取る。
  test('pnpm/action-setup 以外の version: には反応しないこと', () => {
    expect(
      check(
        '      - uses: actions/setup-java@v4\n        with:\n          version: 17\n' +
          '      - uses: some/other-action@v1\n        with:\n          version: latest\n',
      ),
    ).toHaveLength(0);
  });

  test('action-setup 形式で一致していれば違反なし', () => {
    expect(
      check('        uses: pnpm/action-setup@v4\n        with:\n          version: 10.34.9\n'),
    ).toHaveLength(0);
  });

  test('action-setup の version が式なら判定しないこと', () => {
    expect(
      check(
        '        uses: pnpm/action-setup@v4\n        with:\n          version: ${{ matrix.pnpm }}\n',
      ),
    ).toHaveLength(0);
  });
});

// NOTE(#1349 review): the gap this half of the check closes. Step 1 froze the
// pnpm paths and left eleven `bun install` calls — the ordinary backend CI and
// the distribution build among them — so those jobs could resolve dependencies
// the committed bun.lock never recorded while the dedicated Frozen Install job
// stayed green. That job proves the lockfile is installable; it cannot stop
// another job from resolving something else.
describe('frozen install — 捕まえるべきもの', () => {
  test.each([
    ['bun', '        run: bun install\n'],
    ['pnpm', '        run: pnpm install\n'],
    ['npm', '        run: npm install\n'],
    ['npm ci', '        run: npm ci\n'],
    ['bun i', '      run: bun i\n'],
  ])('%s の非 frozen install', (_label, yaml) => {
    const found = checkFrozen(yaml);
    expect(found).toHaveLength(1);
    expect(found[0]!.tool).toBe('lockfile');
    expect(found[0]!.expected).toContain('--frozen-lockfile');
  });

  test('同一ファイル内の複数箇所をすべて報告すること', () => {
    expect(checkFrozen('        run: bun install\n        run: pnpm install\n')).toHaveLength(2);
  });

  test('行番号を正しく報告すること', () => {
    const found = checkFrozen('a\nb\n        run: bun install\n');
    expect(found[0]!.line).toBe(3);
  });
});

describe('frozen install — 見逃すべきもの', () => {
  test.each([
    ['frozen 付き bun', '        run: bun install --frozen-lockfile\n'],
    ['frozen 付き pnpm', '        run: pnpm install --frozen-lockfile\n'],
    ['パッケージ指定の install', '        run: bun install elysia\n'],
    ['install を含む別コマンド', '        run: bunx playwright install\n'],
    ['コメント内の記述', '        # run: bun install\n'],
    ['echo の中の記述', '        run: echo "cd rapitas-backend && bun install"\n'],
  ])('%s', (_label, yaml) => {
    expect(checkFrozen(yaml)).toHaveLength(0);
  });

  test('lockfile 更新ジョブは対象外（再解決がその目的）', () => {
    expect(checkFrozen('        run: bun install\n', 'update-lockfiles.yml')).toHaveLength(0);
  });
});

// NOTE: setup-bun v1 downloads Bun from bun.sh, which returned 502 long enough to
// cancel Quick Build Check at its 15-minute limit (PR #2373). v2 jobs kept passing.
const SETUP_BUN_V1_SHA = 'f4d14e03ff726c06358e5557344e1da148b56cf7';
const SETUP_BUN_V2_SHA = '0c5077e51419868618aeaa5fe8019c62421857d6';
const WORKFLOWS_DIR = join(import.meta.dir, '..', '..', '.github', 'workflows');

/** The parts of a workflow that can reference an action. */
type Workflow = { jobs?: Record<string, { uses?: unknown; steps?: unknown } | null> };

/**
 * Judge every setup-bun `uses` value of a workflow. YAML comments and other keys
 * are never read, so text that merely mentions the action cannot match.
 */
function findSetupBunRefs(content: string, file: string) {
  const jobs = (Bun.YAML.parse(content) as Workflow | null)?.jobs;
  // Without this, a workflow that could not be understood would pass unexamined.
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) {
    throw new Error(`${file}: jobs is not a mapping`);
  }
  return Object.entries(jobs).flatMap(([id, job]) => {
    const steps: unknown[] = Array.isArray(job?.steps) ? job.steps : [];
    const values = [
      { location: `${file}:jobs.${id}.uses`, uses: job?.uses },
      ...steps.map((step, index) => ({
        location: `${file}:jobs.${id}.steps[${index}]`,
        uses: (step as { uses?: unknown } | null)?.uses,
      })),
    ];
    return values.flatMap(({ location, uses }) => {
      if (typeof uses !== 'string' || !uses.startsWith('oven-sh/setup-bun@')) return [];
      const version = uses.slice(uses.indexOf('@') + 1);
      const outdated =
        version === SETUP_BUN_V1_SHA || version === 'v1' || version.startsWith('v1.');
      return [{ location, outdated }];
    });
  });
}

/** Read the setup-bun references of all workflow files in a directory. */
function readSetupBunRefs(dir: string) {
  return readdirSync(dir)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => findSetupBunRefs(readFileSync(join(dir, file), 'utf8'), file));
}

/** List the locations of the outdated references. */
function outdatedLocations(refs: { location: string; outdated: boolean }[]) {
  return refs.filter((ref) => ref.outdated).map((ref) => ref.location);
}

/** A workflow whose only job has the given step list entry. */
function withStep(step: string) {
  return `jobs:\n  a:\n    steps:\n      - ${step}\n`;
}

const STEP = 'w.yml:jobs.a.steps[0]';
const OLD = [{ location: STEP, outdated: true }];
const CURRENT = [{ location: STEP, outdated: false }];

describe('setup-bun の固定先', () => {
  test('実ワークフローに setup-bun v1 固定が残っていないこと', () => {
    expect(outdatedLocations(readSetupBunRefs(WORKFLOWS_DIR))).toEqual([]);
  });

  test('実ワークフローの setup-bun 参照を読めていること', () => {
    expect(readSetupBunRefs(WORKFLOWS_DIR).length).toBeGreaterThan(0);
    expect(() => readSetupBunRefs(join(WORKFLOWS_DIR, 'missing'))).toThrow();
  });

  test.each([
    ['空の内容', ''],
    ['jobs なし', 'name: x\n'],
    ['jobs が null', 'jobs:\n'],
  ])('jobs を読めないワークフローは失敗する: %s', (_label, yaml) => {
    expect(() => findSetupBunRefs(yaml, 'w.yml')).toThrow('w.yml');
  });

  test.each([
    [SETUP_BUN_V1_SHA, OLD],
    ['v1', OLD],
    ['v1.2.0', OLD],
    ['v2', CURRENT],
    ['v10', CURRENT],
    [SETUP_BUN_V2_SHA, CURRENT],
  ])('版の指定ごとの判定: @%s', (version, expected) => {
    const yaml = withStep(`uses: oven-sh/setup-bun@${version}`);
    expect(findSetupBunRefs(yaml, 'w.yml')).toEqual(expected);
  });

  test.each([
    [
      'jobs.<id>.uses の v1',
      'jobs:\n  a:\n    uses: oven-sh/setup-bun@v1\n',
      [{ location: 'w.yml:jobs.a.uses', outdated: true }],
    ],
    ['単一引用符', withStep("uses: 'oven-sh/setup-bun@v1'"), OLD],
    ['二重引用符', withStep('uses: "oven-sh/setup-bun@v1"'), OLD],
    ['CRLF', withStep('uses: oven-sh/setup-bun@v1').replace(/\n/g, '\r\n'), OLD],
    [
      'flow 形式で name に v2、uses に v1',
      withStep("{ name: 'oven-sh/setup-bun@v2', uses: 'oven-sh/setup-bun@v1' }"),
      OLD,
    ],
    [
      'flow 形式で name に v3、uses に v1 の SHA',
      withStep(`{ name: 'oven-sh/setup-bun@v3', uses: 'oven-sh/setup-bun@${SETUP_BUN_V1_SHA}' }`),
      OLD,
    ],
    ['v1 の SHA に # v2 の注記', withStep(`uses: oven-sh/setup-bun@${SETUP_BUN_V1_SHA} # v2`), OLD],
    ['v2 に # v1 の注記', withStep('uses: oven-sh/setup-bun@v2 # v1'), CURRENT],
    ['コメント行', withStep('run: x\n      # uses: oven-sh/setup-bun@v1'), []],
    ['name', withStep('name: Migrate from oven-sh/setup-bun@v1'), []],
    ['run', withStep("run: echo 'oven-sh/setup-bun@v1'"), []],
    ['env', withStep("env: { OLD_ACTION: 'oven-sh/setup-bun@v1' }"), []],
    ['description', withStep("description: 'Previously used oven-sh/setup-bun@v1'"), []],
    [
      '別 action の末尾コメント',
      withStep('uses: actions/setup-node@v4 # oven-sh/setup-bun@v1'),
      [],
    ],
    ['別の再利用ワークフロー', 'jobs:\n  a:\n    uses: org/repo/.github/workflows/x.yml@v1\n', []],
  ])('uses の位置と書式ごとの判定: %s', (_label, yaml, expected) => {
    expect(findSetupBunRefs(yaml, 'w.yml')).toEqual(expected);
  });
});
