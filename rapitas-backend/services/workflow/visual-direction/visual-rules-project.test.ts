/**
 * visual-rules-project.test
 *
 * Which projects carry visual rules, and which task titles receive them (task 2064).
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hasVisualRules,
  isVisualRulesTaskTitle,
  visualRulesRepository,
  VISUAL_RULES_CRITERION,
} from './visual-rules-project';

const dirs: string[] = [];
function project(withRules: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'visual-rules-'));
  dirs.push(dir);
  if (withRules) {
    mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'design', 'visual.md'), '# 見た目の決まり\n');
  }
  return dir;
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('hasVisualRules', () => {
  it('returns false without a working directory', async () => {
    expect(await hasVisualRules(null)).toBe(false);
    expect(await hasVisualRules('   ')).toBe(false);
  });

  it('is true only when the project has docs/design/visual.md', async () => {
    expect(await hasVisualRules(project(true))).toBe(true);
    expect(await hasVisualRules(project(false))).toBe(false);
  });

  it('excludes rapitas even with visual.md', async () => {
    const real = visualRulesRepository.isRapitas;
    visualRulesRepository.isRapitas = async () => true;
    try {
      expect(await hasVisualRules(project(true))).toBe(false);
    } finally {
      visualRulesRepository.isRapitas = real;
    }
    // The running checkout itself is recognised without any substitution.
    expect(await visualRulesRepository.isRapitas(process.cwd())).toBe(true);
  });
});

describe('criterion and titles', () => {
  it('matches screen and feature tasks only', () => {
    expect(isVisualRulesTaskTitle('[UI] 一覧')).toBe(true);
    expect(isVisualRulesTaskTitle('[F-01] ログイン')).toBe(true);
    expect(isVisualRulesTaskTitle('[ENV] 環境')).toBe(false);
    expect(isVisualRulesTaskTitle('[DOC] 文書')).toBe(false);
    expect(isVisualRulesTaskTitle('一覧の [UI]')).toBe(false);
  });

  it('names the rules, the variables and the forbidden forms', () => {
    for (const part of ['docs/design/visual.md', 'CSS の変数', '#rrggbb', 'rgb()', 'hsl()']) {
      expect(VISUAL_RULES_CRITERION).toContain(part);
    }
  });
});
