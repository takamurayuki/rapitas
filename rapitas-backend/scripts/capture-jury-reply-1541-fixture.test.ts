/**
 * capture-jury-reply-1541-fixture tests
 *
 * Covers the read-without-existence-check and atomic-replace helpers of the capture script.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJsonOrEmpty, writeFileAtomic } from './capture-jury-reply-1541-fixture';

const dirs: string[] = [];
const makeDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'capture-fixture-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('readJsonOrEmpty', () => {
  test('returns an empty object when the file is missing', () => {
    expect(readJsonOrEmpty(join(makeDir(), 'none.json'))).toEqual({});
  });

  test('parses an existing file', () => {
    const p = join(makeDir(), 'a.json');
    writeFileSync(p, '{"a":1}');
    expect(readJsonOrEmpty(p)).toEqual({ a: 1 });
  });

  test('does not treat a corrupt file as empty', () => {
    const p = join(makeDir(), 'bad.json');
    writeFileSync(p, '{oops');
    expect(() => readJsonOrEmpty(p)).toThrow();
  });

  test('does not swallow non-ENOENT read errors', () => {
    const p = join(makeDir(), 'dir.json');
    mkdirSync(p);
    expect(() => readJsonOrEmpty(p)).toThrow();
  });
});

describe('writeFileAtomic when the temp name is already taken', () => {
  test('leaves a planted regular file untouched and does not write the target', () => {
    const d = makeDir();
    const p = join(d, 'f.json');
    writeFileSync(`${p}.fixed.tmp`, 'planted');
    expect(() => writeFileAtomic(p, 'new', () => 'fixed')).toThrow();
    expect(readFileSync(`${p}.fixed.tmp`, 'utf8')).toBe('planted');
    expect(existsSync(p)).toBe(false);
  });

  test('leaves a planted symlink and its target untouched', () => {
    const d = makeDir();
    const p = join(d, 'f.json');
    const victim = join(d, 'victim.txt');
    writeFileSync(victim, 'keep');
    try {
      symlinkSync(victim, `${p}.fixed.tmp`);
    } catch {
      return; // symlink creation needs privileges on some Windows setups
    }
    expect(() => writeFileAtomic(p, 'new', () => 'fixed')).toThrow();
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(existsSync(`${p}.fixed.tmp`)).toBe(true); // lstat-visible link still there
  });

  test('a planted directory is also left alone', () => {
    const d = makeDir();
    const p = join(d, 'f.json');
    mkdirSync(`${p}.fixed.tmp`);
    expect(() => writeFileAtomic(p, 'new', () => 'fixed')).toThrow();
    expect(existsSync(`${p}.fixed.tmp`)).toBe(true);
  });
});

describe('writeFileAtomic', () => {
  test('does not write through a pre-planted temp name (wx, unpredictable name)', () => {
    const d = makeDir();
    const p = join(d, 'f.json');
    const victim = join(d, 'victim.txt');
    writeFileSync(victim, 'keep');
    writeFileAtomic(p, 'new');
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(readdirSync(d).sort()).toEqual(['f.json', 'victim.txt']);
  });

  test('replaces the target and leaves no temp file', () => {
    const d = makeDir();
    const p = join(d, 'f.json');
    writeFileSync(p, 'old');
    writeFileAtomic(p, 'new');
    expect(readFileSync(p, 'utf8')).toBe('new');
    expect(readdirSync(d)).toEqual(['f.json']);
  });

  test('removes the temp file when the rename fails', () => {
    const d = makeDir();
    const p = join(d, 'target');
    mkdirSync(p); // renaming a file over a directory fails
    expect(() => writeFileAtomic(p, 'x')).toThrow();
    expect(readdirSync(d)).toEqual(['target']);
  });
});
