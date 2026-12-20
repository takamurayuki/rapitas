/**
 * color-literal-check.test
 *
 * The check over real temporary git repositories, through runCiOnlyChecks (task 2064).
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { unlinkSync } from 'node:fs';
import { visualRulesRepository } from '../../../workflow/visual-direction/visual-rules-project';
import { catalogEntry } from '../check-catalog/catalog';
import { makeCatalogRepo, type CatalogRepo } from '../check-catalog/catalog-repo.fixture';
import { colorLiteralCheck } from './color-literal-check';
import { runCiOnlyChecks } from './index';

setDefaultTimeout(60_000);

let repo: CatalogRepo | null = null;
afterEach(() => {
  repo?.cleanup();
  repo = null;
});

const RULES = { 'docs/design/visual.md': '# 見た目の決まり\n' };

/** Base on `develop`, work on a feature branch — otherwise the diff base is HEAD. */
function featureRepo(base: Record<string, string>): CatalogRepo {
  const r = makeCatalogRepo(base, { withScripts: false });
  r.git('branch', '-M', 'develop');
  r.git('checkout', '-q', '-b', 'feature');
  return r;
}

const colorCheck = async (dir: string) =>
  (await runCiOnlyChecks(dir, [], 'develop')).find((c) => c.name === 'color-literal');

describe('color literal check', () => {
  test('runCiOnlyChecks reports the color literal', async () => {
    repo = featureRepo({ ...RULES, 'src/a.css': 'a { margin: 0; }\n' });
    repo.write('src/a.css', 'a { margin: 0; }\nb { color: #ff0000; }\n');
    const check = await colorCheck(repo.dir);
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(check?.failureFiles).toEqual(['src/a.css']);
    expect(check?.details).toContain('src/a.css:2 #ff0000');
    expect(check?.advisory).toBeUndefined();
    expect(catalogEntry('color-literal')?.fixHint).toContain('docs/design/visual.css');
  });

  test('runCiOnlyChecks reports a color inside a Tailwind arbitrary value', async () => {
    repo = featureRepo(RULES);
    repo.write(
      'src/a.tsx',
      'export const A = () => <div className="shadow-[0_4px_10px_rgba(0,0,0,0.5)]" />;\n',
    );
    const check = await colorCheck(repo.dir);
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(check?.details).toContain('src/a.tsx:1 rgba(0,0,0,0.5)');
  });

  test('fails on an added hex color in css', async () => {
    repo = featureRepo(RULES);
    repo.write('src/a.css', 'a { color: #ff0000; }\n');
    expect(await colorCheck(repo.dir)).toMatchObject({ ok: false });
  });

  test('passes a diff that only uses variables', async () => {
    repo = featureRepo(RULES);
    repo.write('src/a.css', 'a { color: var(--color-text); }\n');
    expect(await colorCheck(repo.dir)).toMatchObject({ ran: true, ok: true, errorCount: 0 });
  });

  test('explains the escape for a color-shaped string', async () => {
    repo = featureRepo(RULES);
    repo.write('src/a.ts', "export const el = document.querySelector('#add');\n");
    const check = await colorCheck(repo.dir);
    expect(check?.details).toContain('src/a.ts:1 #add');
    expect(check?.details).toContain('変数のファイルに移す');
  });

  test('reports a multiline function when only a continuation line was added', async () => {
    repo = featureRepo({ ...RULES, 'src/a.css': 'a { color: rgb(\n var(--x)\n ); }\n' });
    repo.write('src/a.css', 'a { color: rgb(\n 0, 0, 0\n ); }\n');
    expect((await colorCheck(repo.dir))?.details).toContain('src/a.css:1 rgb( 0, 0, 0 )');
  });

  test('fails on a color assigned to a variable named src', async () => {
    repo = featureRepo(RULES);
    repo.write('src/a.ts', "const src='#ff0000'; element.style.color=src;\n");
    expect(await colorCheck(repo.dir)).toMatchObject({ ran: true, ok: false, errorCount: 1 });
  });

  test('ignores colors on unchanged lines', async () => {
    repo = featureRepo({ ...RULES, 'src/a.css': 'a { color: #111111; }\n' });
    repo.write('src/a.css', 'a { color: #111111; }\nb { margin: 0; }\n');
    expect(await colorCheck(repo.dir)).toMatchObject({ ok: true });
  });

  test('reports nothing for a deletion-only diff', async () => {
    repo = featureRepo({ ...RULES, 'src/a.css': 'a { color: #111111; }\n', 'src/b.css': 'b{}\n' });
    repo.write('src/a.css', '');
    unlinkSync(`${repo.dir}/src/b.css`);
    expect(await colorCheck(repo.dir)).toMatchObject({ ran: true, ok: true });
  });

  test('finds committed and untracked additions', async () => {
    repo = featureRepo(RULES);
    repo.write('src/done.css', 'a { color: #222222; }\n');
    // NOTE: The fixture passes a git identity; CI runners have none configured.
    repo.commit('add');
    repo.write('src/new.css', 'a { color: #333333; }\n');
    const check = await colorCheck(repo.dir);
    expect(check?.failureFiles?.sort()).toEqual(['src/done.css', 'src/new.css']);
  });

  test('handles CRLF and non-ASCII paths', async () => {
    repo = featureRepo({ ...RULES, '画面/一覧.css': 'a {}\r\n' });
    repo.write('画面/一覧.css', 'a {}\r\nb {\r\n  color: #444444;\r\n}\r\n');
    expect((await colorCheck(repo.dir))?.details).toContain('画面/一覧.css:3 #444444');
  });

  test('does not read added entries it would never scan, such as a submodule', async () => {
    repo = featureRepo(RULES);
    const head = repo.git('rev-parse', 'HEAD').trim();
    repo.write('vendor/lib/keep.txt', 'x\n');
    repo.git('update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`);
    expect(await colorCheck(repo.dir)).toMatchObject({ ran: true, ok: true });
  });

  test('adds no check without visual.md', async () => {
    repo = featureRepo({ 'src/a.css': 'a {}\n' });
    repo.write('src/a.css', 'a { color: #ff0000; }\n');
    expect(await colorCheck(repo.dir)).toBeUndefined();
  });

  test('excludes rapitas even with visual.md', async () => {
    repo = featureRepo(RULES);
    repo.write('src/a.css', 'a { color: #ff0000; }\n');
    const real = visualRulesRepository.isRapitas;
    visualRulesRepository.isRapitas = async () => true;
    try {
      expect(await colorCheck(repo.dir)).toBeUndefined();
    } finally {
      visualRulesRepository.isRapitas = real;
    }
  });

  test('is unverifiable when the diff cannot be read', async () => {
    repo = featureRepo(RULES);
    const check = await colorLiteralCheck(repo.dir, 'develop', async () => {
      throw new Error('git diff failed');
    });
    expect(check).toMatchObject({ ran: false, ok: false, unverifiable: true });
  });

  test('is unverifiable when presence cannot be read', async () => {
    const real = visualRulesRepository.isRapitas;
    visualRulesRepository.isRapitas = async () => {
      throw new Error('git down');
    };
    repo = featureRepo(RULES);
    try {
      expect(await colorCheck(repo.dir)).toMatchObject({ ok: false, unverifiable: true });
    } finally {
      visualRulesRepository.isRapitas = real;
    }
  });
});
