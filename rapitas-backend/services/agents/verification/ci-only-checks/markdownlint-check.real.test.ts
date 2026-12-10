/**
 * markdownlint-check — the real tool (task 1851)
 *
 * The one case that runs `npx --yes markdownlint-cli2` with the repository's own
 * config, so it needs the network on a cold npm cache. A tool that cannot start
 * fails this test; it is never skipped.
 */
import { afterAll, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { markdownlintCheck } from './markdownlint-check';

const REPO = join(import.meta.dir, '..', '..', '..', '..', '..');
const NOTES = 'rapitas-backend/scripts/ci-gate-tests-notes.md';
const CONFIGS = ['.markdownlint.json', '.markdownlintignore', '.github/workflows/markdownlint.yml'];

const dir = mkdtempSync(join(tmpdir(), 'rapitas-mdlint-real-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function place(rel: string): string {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  return join(dir, rel);
}

test('finds the three MD018 lines of the 1707 notes', async () => {
  for (const rel of CONFIGS) copyFileSync(join(REPO, rel), place(rel));
  // The notes are fixed today: dropping "Issue " restores what task 1707 committed.
  const lines = readFileSync(join(REPO, NOTES), 'utf8').split('\n');
  const expected = ['#1000:', '#1285:', '#1410:'].map((issue) => {
    const index = lines.findIndex((line) => line.startsWith(`Issue ${issue}`));
    expect(index, `no line starts with "Issue ${issue}"`).toBeGreaterThanOrEqual(0);
    lines[index] = lines[index]!.slice('Issue '.length);
    return index + 1;
  });
  writeFileSync(place(NOTES), lines.join('\n'));

  const check = await markdownlintCheck(dir, [NOTES]);

  expect(check, check.details).toMatchObject({ ran: true, ok: false, errorCount: 3 });
  const reported = [...check.details.matchAll(/^(\S+):(\d+) MD018/gm)];
  expect(reported.map((m) => m[1])).toEqual([NOTES, NOTES, NOTES]);
  expect(reported.map((m) => Number(m[2]))).toEqual(expected);
}, 180_000);
