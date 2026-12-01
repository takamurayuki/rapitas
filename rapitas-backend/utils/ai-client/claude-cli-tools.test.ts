/**
 * claude-cli-tools tests
 *
 * What each access level hands the CLI. `search` must not open page fetching:
 * fetching is the backend's job, behind the URL guard.
 */
import { describe, expect, test } from 'bun:test';
import { toolArgsFor } from './claude-cli-tools';

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('toolArgsFor', () => {
  test('search allows WebSearch only and denies fetching and the rest', () => {
    const args = toolArgsFor('search');
    expect(after(args, '--tools')).toBe('WebSearch');
    expect(after(args, '--allowedTools')).toBe('WebSearch');
    const denied = after(args, '--disallowedTools').split(',');
    for (const tool of ['WebFetch', 'Bash', 'Read', 'Write', 'Edit', 'Task']) {
      expect(denied).toContain(tool);
    }
    expect(denied).not.toContain('WebSearch');
    expect(args).toContain('--strict-mcp-config');
  });

  test('none and web are unchanged', () => {
    const none = toolArgsFor('none');
    expect(none[0]).toBe('--disallowedTools');
    expect(none[1]).toBe(
      'Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task,NotebookEdit,TodoWrite,MultiEdit',
    );
    expect(after(none, '--tools')).toBe('');
    expect(toolArgsFor('web')).toEqual(['--allowedTools', 'WebSearch,WebFetch']);
  });
});
