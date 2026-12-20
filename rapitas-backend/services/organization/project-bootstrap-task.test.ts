/**
 * project-bootstrap-task.test
 *
 * 文書だけのプロジェクトに環境構築タスクを先行させる判定と、その内容を固定する。
 *
 * 実測の背景: 既存の環境構築タスク2件は結果が正反対だった。TempoRaid の 1153 は
 * 「設計書に従い、指定の技術スタックで環境構築を行なう」で完了、ContextFlow の 1152 は
 * 「要件定義書、設計書に従って実装する。」の1行だけで、2026-10-08 に質問を出して
 * draft に戻り以後 blocked のまま。差は記述の具体性だったので、設計書の技術スタックを
 * タスクに引き写すことをテストで固定する。
 */
import { describe, expect, test, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { detectBootstrapPackageManager } from './project-bootstrap-package-manager';
import { fileBootstrapTask } from '../scheduling/requirement-intake-filers';
import type { RequirementIntakeDeps } from '../scheduling/requirement-intake-types';
import {
  needsEnvironmentBootstrap,
  toBootstrapTaskPayload,
  stackLines,
  BOOTSTRAP_TASK_PREFIX,
  RUNTIME_CONFIG_FILE,
} from './project-bootstrap-task';

describe('needsEnvironmentBootstrap', () => {
  test('要件定義書があり manifest が無ければ環境構築が必要', () => {
    expect(needsEnvironmentBootstrap({ hasRequirements: true, hasManifest: false })).toBe(true);
  });

  test('要件定義書が無ければ対象外（そもそも起票する材料がない）', () => {
    expect(needsEnvironmentBootstrap({ hasRequirements: false, hasManifest: false })).toBe(false);
  });

  // 実測 2026-10-12: プロジェクト生成が scaffold(package.json 等)を作成時に
  // 書き出すようになったため、新規プロジェクトは最初から manifest を持つ。
  // manifest の有無だけで判定すると [ENV] タスクは**決して**起票されず、
  // プレビュー設定(rapitas.runtime.json)を登録する唯一の経路が消える。
  // runtime-smoke はオプトインなので、以降の全機能が静的検査だけで合格し、
  // TempoRaid(12機能・初期画面のみ)と同じ結果になる。
  // この2つの変更は同時に入って互いを打ち消していた。
  test('manifest があってもプレビュー設定が無ければ環境構築が必要', () => {
    expect(
      needsEnvironmentBootstrap({
        hasRequirements: true,
        hasManifest: true,
        hasRuntimeConfig: false,
      }),
    ).toBe(true);
  });

  test('manifest とプレビュー設定が両方あれば不要（構築済み）', () => {
    expect(
      needsEnvironmentBootstrap({
        hasRequirements: true,
        hasManifest: true,
        hasRuntimeConfig: true,
      }),
    ).toBe(false);
  });

  test('プレビュー設定があっても manifest が無ければ必要（依存が入らない）', () => {
    expect(
      needsEnvironmentBootstrap({
        hasRequirements: true,
        hasManifest: false,
        hasRuntimeConfig: true,
      }),
    ).toBe(true);
  });

  test('hasRuntimeConfig 未指定は未登録として扱う（既定で安全側）', () => {
    // 呼び出し側が渡し忘れたときに「登録済み」と誤認すると、起動確認が
    // 静かに無効化される。欠落は必ず「未登録」に倒す。
    expect(needsEnvironmentBootstrap({ hasRequirements: true, hasManifest: true })).toBe(true);
  });
});

describe('プレビュー設定の受入基準は起動ポートの契約を明示する (2026-10-12)', () => {
  // 実測: #1212 のエージェントは受入基準「起動コマンドと待ち受けURLが記載されている」
  // を満たす形で {"start":"pnpm dev -p 3210","url":"http://localhost:3210"} を書いた。
  // 基準がポート固定も localhost も禁じていなかったため、ハーネスが割り当てた
  // ポートで起動できず、Next.js が 3000→3001 と自動インクリメントして
  // バックエンドのポートを奪った。基準側で形を縛る。
  const payload = () =>
    toBootstrapTaskPayload({ themeId: 1, projectName: 'x', design: null, hasManifest: true });

  test('受入基準が {port} プレースホルダを要求する', () => {
    const all = payload().acceptanceCriteria.join('\n');
    expect(all).toContain('{port}');
  });

  test('受入基準が 127.0.0.1 を要求する', () => {
    expect(payload().acceptanceCriteria.join('\n')).toContain('127.0.0.1');
  });

  test('制約が rapitas の予約ポートを禁じる', () => {
    const all = [...payload().constraints, ...payload().acceptanceCriteria].join('\n');
    expect(all).toContain('3000');
    expect(all).toContain('3001');
  });

  // 実測 2026-10-12 (#1212): 「dev サーバーを起動して HTTP 200 を確認せよ」と
  // 求めた結果、検証者が手動起動し、kill を禁止されているため 6 プロセスが
  // 孤児化した。1周ごとに増えるので、起動はハーネスに任せる。
  test('dev サーバーの手動起動を禁じる', () => {
    const all = [...payload().constraints, ...payload().acceptanceCriteria].join('\n');
    expect(all).toContain('手動');
    expect(all).toContain('孤児');
  });

  test('起動確認の根拠は runtime-smoke の結果に置く', () => {
    expect(payload().acceptanceCriteria.join('\n')).toContain('runtime-smoke');
  });
});

describe('stackLines', () => {
  const design = `# アーキテクチャ概要

クライアントとサーバー。

# 技術スタック

| 区分 | 技術 | バージョン |
| --- | --- | --- |
| FW | Next.js | 16 |
| DB | PostgreSQL | 16 |

# API設計

- POST /api/x
`;

  test('設計書の技術スタックセクションを取り出す', () => {
    const lines = stackLines(design);
    expect(lines.some((l) => l.includes('Next.js'))).toBe(true);
    expect(lines.some((l) => l.includes('PostgreSQL'))).toBe(true);
    // 次のセクションは含めない
    expect(lines.some((l) => l.includes('/api/x'))).toBe(false);
  });

  test('設計書が無い・セクションが無いときは空', () => {
    expect(stackLines(null)).toEqual([]);
    expect(stackLines('# 概要\n\nなにか\n')).toEqual([]);
  });

  test('英語見出しでも拾う', () => {
    expect(stackLines('# Tech Stack\n\n- Vite\n').some((l) => l.includes('Vite'))).toBe(true);
  });
});

describe('toBootstrapTaskPayload', () => {
  const design = '# 技術スタック\n\n| FW | Next.js | 16 |\n';

  test('タイトルに接頭辞とプロジェクト名が入る（タイトル一致で冪等にするため）', () => {
    const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'ContextFlow', design });
    expect(p.title.startsWith(BOOTSTRAP_TASK_PREFIX)).toBe(true);
    expect(p.title).toContain('ContextFlow');
    expect(p.themeId).toBe(34);
  });

  test('設計書の技術スタックを description に引き写す（1152 が止まった原因の除去）', () => {
    const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'X', design });
    expect(p.description).toContain('Next.js');
  });

  test('技術スタックが無い設計書でも、指示を欠かさず着手可能にする', () => {
    const p = toBootstrapTaskPayload({
      themeId: 34,
      projectName: 'X',
      design: '# 概要\n\nなにか\n',
    });
    expect(p.description).toContain('技術スタックのセクションがありません');
    expect(p.description).not.toContain('undefined');
  });

  test('プレビュー設定の登録が受入基準に必ず入る（runtime-smoke を有効化する唯一の手段）', () => {
    const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'X', design });
    const mentions = p.acceptanceCriteria.filter((c) => c.includes(RUNTIME_CONFIG_FILE));
    expect(mentions.length).toBeGreaterThanOrEqual(2);
    expect(p.goals.some((g) => g.includes(RUNTIME_CONFIG_FILE))).toBe(true);
  });

  test('受入基準は exit code か差分で判定できる形になっている', () => {
    const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'X', design });
    expect(p.acceptanceCriteria.length).toBeGreaterThanOrEqual(4);
    for (const c of p.acceptanceCriteria) {
      expect(c).toMatch(
        /exit 0|差分に含まれている|差分に含まれ|HTTP 200|verify\.md に記録|verify\.md に明記/,
      );
    }
  });

  // 実測 2026-10-18 (#1050): batontime の #1331 がここで止まった。
  // 制約は「worktree では install するな」と言い、受入基準は「install の
  // exit 0 を記録せよ」と要求していた。実装者は worktree で走るので制約は常に
  // 発火し、しかも install ガードは生成プロジェクトのルート自体でも拒否するため、
  // 逃げ道も無い。誰にも満たせない基準は誰も満たさない。
  test('受入基準は install の実行を要求しない（worktree でもルートでもガードに拒否されるため）', () => {
    for (const hasManifest of [true, false]) {
      const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'X', design, hasManifest });
      const demandsInstall = p.acceptanceCriteria.filter(
        (c) => /インストール|install/i.test(c) && /exit 0/.test(c),
      );
      expect(demandsInstall).toEqual([]);
    }
  });

  // コピーした lockfile でも「差分に含まれている」は満たせる。実測: #1331 の実装者は
  // node_modules/.pnpm/lock.yaml をそのまま pnpm-lock.yaml として置いた。manifest との
  // 照合を要求しない限り、この基準は何も測っていない。
  test('lockfile が manifest を網羅していることの照合を受入基準が要求する', () => {
    const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'X', design, hasManifest: true });
    const verifies = p.acceptanceCriteria.filter(
      (c) => /lockfile/.test(c) && /manifest|package\.json/.test(c) && /照合|網羅/.test(c),
    );
    expect(verifies.length).toBeGreaterThanOrEqual(1);
  });

  // コピーで済ませた場合にそれを黙っていられると、検証者は差分だけ見て正しいと判定する。
  test('lockfile の入手元を明記させる（install 以外で用意した場合の出所を隠さない）', () => {
    const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'X', design, hasManifest: true });
    expect(p.acceptanceCriteria.some((c) => /入手元|コピー元/.test(c))).toBe(true);
  });

  // 実測 2026-10-18 (#1058): TempoRaid の start が `pnpm --filter web dev` で、
  // タスク worktree の node_modules がジャンクションだったため pnpm 12 が
  // ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH で起動を拒否し、runtime 検証が一度も
  // 走らず 11 件がブロックされた。言っておかなければ同じ start が書かれる。
  test('start で pnpm のワークスペースタスク実行を使わないよう制約する', () => {
    const p = toBootstrapTaskPayload({
      themeId: 34,
      projectName: 'X',
      design,
      packageManager: 'pnpm',
    });
    const c = p.constraints.find((x) => x.includes('ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH'));
    expect(c).toBeDefined();
    expect(c).toContain('--filter');
    // 禁止だけでは実装者は代替を探す。動く形を同じ行で示す。
    expect(c).toContain('pnpm -C');
  });

  test('機能実装をしないことが制約に入る（環境構築タスクが機能を作り始めないため）', () => {
    const p = toBootstrapTaskPayload({ themeId: 34, projectName: 'X', design });
    expect(p.constraints.some((c) => c.includes('機能の実装はしない'))).toBe(true);
  });
});

describe('環境構築タスクの定型文は人の手なしで通る形になる (#1988)', () => {
  const build = (hasManifest: boolean) =>
    toBootstrapTaskPayload({ themeId: 1, projectName: 'x', design: null, hasManifest });
  const criteria = (hasManifest: boolean) => build(hasManifest).acceptanceCriteria.join('\n');
  const constraints = (hasManifest: boolean) => build(hasManifest).constraints.join('\n');

  for (const hasManifest of [true, false]) {
    describe(`hasManifest=${hasManifest}`, () => {
      test('起動確認は 200 を取得できない場合の記録方法を持つ (T1)', () => {
        const all = criteria(hasManifest);
        expect(all).toContain('結果が取得できた場合は HTTP 200 を記録する');
        expect(all).toContain(
          '取得できない場合は、start に渡した {port} が開発サーバーに届く構成の根拠と、未実施である事実を記録する',
        );
        expect(all).not.toContain('HTTP 200 を得たことが verify.md に記録されている');
      });

      test('バイナリの直接実行は判定した書き方にする (T2)', () => {
        const all = constraints(hasManifest);
        expect(all).toContain('`npx --no-install` でバイナリを直接使う');
        expect(all).not.toContain('`pnpm exec` / `npx`');
      });

      test('readySelector の条件と制約がある (T4, T5)', () => {
        expect(criteria(hasManifest)).toContain('`readySelector` があり、空でない文字列である');
        expect(constraints(hasManifest)).toContain(
          '`readySelector` の値は雛形の文言や見出しに頼らない（例: `#root > *`）。機能の実装で変わる要素を目印にしない',
        );
      });

      test('設定を確かめるテスト 1 ファイルを要求する (T6, T7)', () => {
        expect(criteria(hasManifest)).toContain(
          '`rapitas.runtime.json` を確かめるテストを 1 ファイル足し、差分に含まれ、exit 0 で通る',
        );
        expect(criteria(hasManifest)).toContain(
          '`start` と `url` の両方に {port} がある / `url` のホストが 127.0.0.1 / ' +
            '`start` に 3000 と 3001 が現れない / `start` に `--host 127.0.0.1` 相当の指定がある / ' +
            '`readySelector` が空でない文字列',
        );
        expect(constraints(hasManifest)).toContain(
          'このテストは環境設定の検査で、機能の実装には当たらない',
        );
        expect(constraints(hasManifest)).toContain('依存を足さずに `node --test` を使って');
      });

      test('ポートの伝達は起動せずに確かめられる (T8)', () => {
        const all = constraints(hasManifest);
        expect(all).toContain(
          'ハーネスの起動確認の結果、または {port} が開発サーバーまで届く構成の根拠（start の引数の受け渡しの静的な照合と、設定を確かめるテスト）で確かめる',
        );
        expect(all).not.toContain('そのポートで応答する');
      });

      test('テスト 0 件を認める括弧書きが無い (T9)', () => {
        expect(criteria(hasManifest)).not.toContain('テストが0件の場合');
      });
    });
  }

  test('manifest が無いときは lockfile 名を示す (T10)', () => {
    expect(criteria(false)).toContain(
      'プロジェクトルートに依存関係の manifest と lockfile（`package-lock.json`）が差分に含まれている',
    );
  });

  test('manifest があり lockfile が追跡済みなら作り直さない (T11)', () => {
    expect(criteria(true)).toContain(
      '依存を解決した lockfile（`package-lock.json`）が差分に含まれている。すでにリポジトリにあり manifest と一致する場合は変更せず、その事実を verify.md に記録する',
    );
  });

  test('判定が npm のとき定型文に pnpm が現れない', () => {
    for (const hasManifest of [true, false]) {
      expect(JSON.stringify(build(hasManifest))).not.toContain('pnpm');
    }
  });
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Temporary project root holding exactly the given files. */
function project(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-pm-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const manifest = (packageManager: unknown) => JSON.stringify({ packageManager });
const detect = (files: Record<string, string>) => detectBootstrapPackageManager(project(files));

describe('パッケージ管理の判定と定型文の表記 (#1988)', () => {
  const rows = [
    ['pnpm', 'pnpm-lock.yaml', '`pnpm exec`'],
    ['yarn', 'yarn.lock', '`yarn run`'],
    ['bun', 'bun.lock', '`bunx`'],
    ['npm', 'package-lock.json', '`npx --no-install`'],
  ] as const;

  for (const [pm, lockfile, exec] of rows) {
    test(`判定表: ${pm} は ${exec} と ${lockfile}`, () => {
      expect(detect({ [lockfile]: '' })).toBe(pm);
      for (const hasManifest of [true, false]) {
        const p = toBootstrapTaskPayload({
          themeId: 1,
          projectName: 'x',
          hasManifest,
          packageManager: pm,
        });
        expect(p.constraints.join('\n')).toContain(`${exec} でバイナリを直接使う`);
        expect(p.acceptanceCriteria.join('\n')).toContain(`lockfile（\`${lockfile}\`）`);
      }
    });
  }

  test('判定: 手がかりが無ければ npm', () => {
    expect(detect({})).toBe('npm');
    expect(detect({ 'package.json': '{}' })).toBe('npm');
  });

  test('判定: 読めない package.json は lockfile で決める', () => {
    for (const raw of ['', '{broken', 'null', '[]', manifest(9), manifest(null)]) {
      expect(detect({ 'package.json': raw })).toBe('npm');
      expect(detect({ 'package.json': raw, 'yarn.lock': '' })).toBe('yarn');
    }
  });

  test('判定: packageManager だけで決まる', () => {
    for (const pm of ['pnpm', 'yarn', 'bun'] as const) {
      expect(detect({ 'package.json': manifest(`${pm}@1.0.0`) })).toBe(pm);
    }
  });

  test('判定: lockfile だけで決まる', () => {
    expect(detect({ 'pnpm-lock.yaml': '' })).toBe('pnpm');
    expect(detect({ 'yarn.lock': '' })).toBe('yarn');
    expect(detect({ 'bun.lock': '' })).toBe('bun');
    expect(detect({ 'bun.lockb': '' })).toBe('bun');
  });

  test('判定: package-lock.json は npm', () => {
    expect(detect({ 'package-lock.json': '{}' })).toBe('npm');
  });

  test('判定: 複数の手がかりは表の順で決まる', () => {
    expect(detect({ 'package.json': manifest('yarn@4'), 'pnpm-lock.yaml': '' })).toBe('pnpm');
    expect(detect({ 'package.json': manifest('pnpm@9'), 'yarn.lock': '' })).toBe('pnpm');
    expect(detect({ 'package.json': manifest('bun@1'), 'yarn.lock': '' })).toBe('yarn');
    expect(detect({ 'bun.lock': '', 'package-lock.json': '{}' })).toBe('bun');
  });

  test('判定: BOM 付きの package.json を読む', () => {
    expect(detect({ 'package.json': `\uFEFF${manifest('yarn@4')}` })).toBe('yarn');
  });

  test('判定: 大文字の packageManager は一致しない', () => {
    expect(detect({ 'package.json': manifest('PNPM@9') })).toBe('npm');
  });

  test('判定: 存在しないディレクトリは npm', () => {
    expect(detectBootstrapPackageManager(path.join(project(), 'missing'))).toBe('npm');
  });
});

describe('fileBootstrapTask — 本番の入口から判定が本文に届く (#1988)', () => {
  type Payload = ReturnType<typeof toBootstrapTaskPayload>;

  async function file(files: Record<string, string>): Promise<Payload> {
    const created: Payload[] = [];
    const deps = {
      readDesign: async () => null,
      createTask: async (payload: Payload) => {
        created.push(payload);
        return { id: 1 };
      },
    } as unknown as RequirementIntakeDeps;
    expect(await fileBootstrapTask(34, project(files), 'develop', [], deps)).toBe(1);
    return created[0];
  }

  test('fileBootstrapTask: yarn.lock のプロジェクトは yarn の文で起票する', async () => {
    const p = await file({ 'yarn.lock': '' });
    expect(p.constraints.join('\n')).toContain('`yarn run` でバイナリを直接使う');
    expect(p.acceptanceCriteria.join('\n')).toContain('lockfile（`yarn.lock`）');
  });

  test('fileBootstrapTask: 起票する本文は新しい定型文になる', async () => {
    const p = await file({});
    const criteria = p.acceptanceCriteria.join('\n');
    expect(criteria).toContain('結果が取得できた場合は HTTP 200 を記録する');
    expect(criteria).toContain('`readySelector` があり、空でない文字列である');
    expect(criteria).toContain('確かめるテストを 1 ファイル足し');
  });

  test('fileBootstrapTask: pnpm のときだけワークスペースの注意が入る', async () => {
    const warns = async (files: Record<string, string>) =>
      (await file(files)).constraints.some((c) => c.includes('pnpm --filter'));
    expect(await warns({ 'pnpm-lock.yaml': '' })).toBe(true);
    expect(await warns({ 'yarn.lock': '' })).toBe(false);
    expect(await warns({})).toBe(false);
  });

  // #2002: the rule moved into resolvePackageManager, which the filer reaches only
  // through detectBootstrapPackageManager.
  test('fileBootstrapTask: BOM 付きの packageManager と壊れた package.json も判定が届く', async () => {
    const text = async (files: Record<string, string>) =>
      (await file(files)).constraints.join('\n');
    const declared = `\uFEFF${manifest('pnpm@9')}`;
    expect(await text({ 'package.json': declared })).toContain('`pnpm exec` でバイナリを直接使う');
    expect(await text({ 'package.json': '{broken', 'bun.lockb': '' })).toContain(
      '`bunx` でバイナリを直接使う',
    );
  });
});
