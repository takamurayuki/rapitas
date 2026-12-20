/**
 * project-required-checks.test
 *
 * Every way `gh pr checks --required` answers: green, red (non-zero exit with JSON), no
 * required checks (non-zero exit with a message) and a failed read.
 */
import { describe, expect, test } from 'bun:test';
import { readRequiredCheckNames } from '../project-required-checks';

const fails = (fields: { stdout?: string; stderr?: string }) => async () => {
  throw Object.assign(new Error('gh exited 1'), fields);
};

describe('readRequiredCheckNames', () => {
  test('asks for the required checks of the PR and returns their names', async () => {
    let asked = '';
    const names = await readRequiredCheckNames('/r', 78, async (command) => {
      asked = command;
      return '[{"name":"verify"}]';
    });
    expect(names).toEqual(['verify']);
    expect(asked).toContain('pr checks 78 --required --json name');
  });

  test('a red or pending PR exits non-zero but still answers', async () => {
    const run = fails({ stdout: '[{"name":"verify"}]' });
    expect(await readRequiredCheckNames('/r', 78, run)).toEqual(['verify']);
  });

  test('a repository that requires nothing is empty, not unreadable', async () => {
    const run = fails({ stdout: '', stderr: "no required checks reported on the 'x' branch" });
    expect(await readRequiredCheckNames('/r', 1, run)).toEqual([]);
  });

  test('an outage or a malformed answer is unreadable', async () => {
    expect(await readRequiredCheckNames('/r', 1, fails({ stderr: 'HTTP 502' }))).toBeNull();
    expect(await readRequiredCheckNames('/r', 1, async () => 'not json')).toBeNull();
    expect(await readRequiredCheckNames('/r', 1, async () => '')).toBeNull();
  });
});
