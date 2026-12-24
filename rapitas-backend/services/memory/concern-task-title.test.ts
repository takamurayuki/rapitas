/**
 * concern-task-title.test
 *
 * The type tag is added once: a concern already titled with its tag keeps a single tag.
 */
import { describe, expect, it } from 'bun:test';
import { withTypePrefix } from './concern-task-title';

describe('withTypePrefix', () => {
  it.each([
    ['Auth flaw', '[Security] Auth flaw'],
    ['[Security] Auth flaw', '[Security] Auth flaw'],
    ['[security] Auth flaw', '[security] Auth flaw'],
    ['[Security]', '[Security]'],
    ['[Securityx] Auth flaw', '[Security] [Securityx] Auth flaw'],
    ['[Bug] Auth flaw', '[Security] [Bug] Auth flaw'],
  ])('題名 %p は %p になる', (title, expected) => {
    expect(withTypePrefix('[Security]', title)).toBe(expected);
  });
});
