/**
 * screen-mock-result-image テスト
 *
 * Scenes A1-A5 of the result-image window (#1977): two fixed names, no path built from input,
 * 404 for anything absent, 413 above 5MB. File operations are injected and counted.
 */
import { describe, test, expect, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readResultImage,
  MAX_RESULT_IMAGE_BYTES,
  fsResultImageIo,
  PNG_SIGNATURE,
  type ResultImageIo,
} from './screen-mock-result-image';

const png = (...rest: number[]) => Buffer.concat([PNG_SIGNATURE, Buffer.from(rest)]);
const file = (size: number, extra: { link?: boolean; dir?: boolean } = {}) => ({
  isFile: () => !extra.dir,
  isSymbolicLink: () => !!extra.link,
  size,
  dev: 1n,
  ino: 1n,
});

/** A fake io: the handle reports what `stat` reports and reads through the `readFile` spy. */
function makeIo(
  over: {
    worktreeOf?: ResultImageIo['worktreeOf'];
    stat?: ResultImageIo['stat'];
    readFile?: (f: string) => Promise<Buffer>;
    realpath?: ResultImageIo['realpath'];
  } = {},
) {
  const stat = over.stat ?? mock(async (_f: string) => file(10));
  const readFile = mock(over.readFile ?? (async (_f: string) => png(1, 2, 3)));
  const io = {
    worktreeOf: over.worktreeOf ?? mock(async (_id: number) => '/wt' as string | null),
    stat,
    readFile,
    realpath: over.realpath ?? mock(async (f: string) => f),
    open: mock(async (f: string) => ({
      stat: async () => stat(f),
      read: async (_max: number) => readFile(f),
      close: async () => {},
    })),
  };
  return io as typeof io & ResultImageIo;
}

describe('readResultImage', () => {
  test('A1 resolves under worktree', async () => {
    const io = makeIo();
    const r = await readResultImage(5, 'result', io);
    expect(r.kind).toBe('ok');
    const target = String(io.readFile.mock.calls[0]?.[0]).replaceAll('\\', '/');
    expect(target).toBe('/wt/.wf-screens/result.png');
  });

  test('A2 serves result-dark', async () => {
    const io = makeIo();
    expect((await readResultImage(5, 'result-dark', io)).kind).toBe('ok');
    expect(String(io.readFile.mock.calls[0]?.[0]).replaceAll('\\', '/')).toBe(
      '/wt/.wf-screens/result-dark.png',
    );
  });

  const bad: [string, unknown][] = [
    ['rejects dot-dot name without reading', '../result'],
    ['rejects separator name without reading', 'a/result'],
    ['rejects backslash name without reading', '..\\result'],
    ['rejects extension name without reading', 'result.png'],
    ['rejects empty name without reading', ''],
    ['rejects prototype keys __proto__', '__proto__'],
    ['rejects prototype keys constructor', 'constructor'],
    ['rejects case and width variants', 'Result'],
    ['rejects full-width variants', 'ｒｅｓｕｌｔ'],
    ['rejects non-string names', undefined],
  ];
  for (const [title, name] of bad) {
    test(title, async () => {
      const io = makeIo();
      expect(await readResultImage(5, name, io)).toEqual({ kind: 'bad_name' });
      expect(io.worktreeOf).not.toHaveBeenCalled();
      expect(io.stat).not.toHaveBeenCalled();
      expect(io.readFile).not.toHaveBeenCalled();
    });
  }

  test('404 for missing worktree', async () => {
    const io = makeIo({ worktreeOf: mock(async () => null) });
    expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'not_found' });
    expect(io.readFile).not.toHaveBeenCalled();
  });

  test('404 for missing file', async () => {
    const io = makeIo({
      stat: mock(async () => {
        throw new Error('ENOENT');
      }),
    });
    expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'not_found' });
  });

  test('treats empty file as missing', async () => {
    const io = makeIo({ stat: mock(async () => file(0)) });
    expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'not_found' });
  });

  test('treats symlink and directory as missing', async () => {
    for (const extra of [{ link: true }, { dir: true }]) {
      const io = makeIo({ stat: mock(async () => file(10, extra)) });
      expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'not_found' });
      expect(io.readFile).not.toHaveBeenCalled();
    }
  });

  test('serves exactly 5MB', async () => {
    const io = makeIo({
      stat: mock(async () => file(MAX_RESULT_IMAGE_BYTES)),
      readFile: mock(async () =>
        Buffer.concat([PNG_SIGNATURE, Buffer.alloc(MAX_RESULT_IMAGE_BYTES - 8, 1)]),
      ),
    });
    expect((await readResultImage(5, 'result', io)).kind).toBe('ok');
  });

  test('413 over 5MB without reading the body', async () => {
    const io = makeIo({ stat: mock(async () => file(MAX_RESULT_IMAGE_BYTES + 1)) });
    expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'too_large' });
    expect(io.readFile).not.toHaveBeenCalled();
  });

  test('413 when the file grew after stat', async () => {
    const io = makeIo({ readFile: mock(async () => Buffer.alloc(MAX_RESULT_IMAGE_BYTES + 1)) });
    expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'too_large' });
  });

  test('parent link leading outside the worktree is not served', async () => {
    const io = makeIo({
      realpath: mock(async (f: string) => (f === '/wt' ? '/wt' : '/outside/result.png')),
    });
    expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'not_found' });
    expect(io.readFile).not.toHaveBeenCalled();
  });

  test('a file that is not a PNG is refused with 415 semantics', async () => {
    for (const body of [Buffer.from('<html>secret</html>'), Buffer.from([0x89, 0x50, 0x4e])]) {
      const io = makeIo({ readFile: async () => body });
      expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'not_png' });
    }
  });

  test('read error maps to 404 without path', async () => {
    const io = makeIo({
      readFile: mock(async () => {
        throw new Error('EACCES /secret/path');
      }),
    });
    expect(await readResultImage(5, 'result', io)).toEqual({ kind: 'not_found' });
  });
});

describe('readResultImage with the real file system', () => {
  /** A worktree whose .wf-screens is a real dir, plus a dir outside and a private dir inside. */
  function layout() {
    const root = mkdtempSync(join(tmpdir(), 'result-image-'));
    const wt = join(root, 'wt');
    const outside = join(root, 'outside');
    const priv = join(wt, 'private');
    for (const d of [wt, outside, priv, join(wt, '.wf-screens')]) mkdirSync(d, { recursive: true });
    for (const n of ['result', 'result-dark']) {
      writeFileSync(
        join(wt, '.wf-screens', n + '.png'),
        Buffer.concat([PNG_SIGNATURE, Buffer.from('real-image')]),
      );
      writeFileSync(join(outside, n + '.png'), 'outside-worktree-content');
      writeFileSync(join(priv, n + '.png'), 'private-content');
    }
    const swapTo = (target: string | null) => {
      rmSync(join(wt, '.wf-screens'), { recursive: true, force: true });
      if (target) symlinkSync(target, join(wt, '.wf-screens'), 'junction');
      else {
        mkdirSync(join(wt, '.wf-screens'));
        for (const n of ['result', 'result-dark'])
          writeFileSync(
            join(wt, '.wf-screens', n + '.png'),
            Buffer.concat([PNG_SIGNATURE, Buffer.from('real-image')]),
          );
      }
    };
    return { root, wt, outside, priv, swapTo };
  }
  const run = (wt: string, name: string, hooks: Partial<ResultImageIo> = {}) =>
    readResultImage(5, name, { worktreeOf: async () => wt, ...fsResultImageIo, ...hooks });

  test('serves the real image', async () => {
    const l = layout();
    try {
      const r = await run(l.wt, 'result');
      expect(r.kind === 'ok' && r.bytes.toString('latin1')).toContain('real-image');
    } finally {
      rmSync(l.root, { recursive: true, force: true });
    }
  });

  // The linked-parent table: every shape of a link at .wf-screens is refused, inside or outside.
  for (const [title, name, target] of [
    ['link to a private dir inside the worktree (result)', 'result', 'priv'],
    ['link to another dir inside the worktree (result-dark)', 'result-dark', 'priv'],
    ['junction pointing outside the worktree (result)', 'result', 'outside'],
    ['junction pointing outside the worktree (result-dark)', 'result-dark', 'outside'],
  ] as const) {
    test(title, async () => {
      const l = layout();
      try {
        l.swapTo(l[target]);
        expect(await run(l.wt, name)).toEqual({ kind: 'not_found' });
      } finally {
        rmSync(l.root, { recursive: true, force: true });
      }
    });
  }

  // The parent is swapped at each step between "decide to read" and "read". The body of the
  // swapped-in directory must never be returned, whichever step the swap lands on.
  for (const name of ['result', 'result-dark']) {
    for (const step of ['open', 'realpath', 'stat'] as const) {
      test(`swap during ${step} is not served (${name})`, async () => {
        const l = layout();
        try {
          let swapped = false;
          const once = () => {
            if (!swapped) {
              swapped = true;
              l.swapTo(l.outside);
            }
          };
          const hooks: Partial<ResultImageIo> = {
            open: async (f) => {
              if (step === 'open') once();
              return fsResultImageIo.open(f);
            },
            realpath: async (f) => {
              if (step === 'realpath') once();
              return fsResultImageIo.realpath(f);
            },
            stat: async (f) => {
              // The second stat is the identity check after realpath.
              if (step === 'stat' && swapped === false && f.endsWith('.png') && opened) once();
              return fsResultImageIo.stat(f);
            },
          };
          let opened = false;
          const realOpen = hooks.open!;
          hooks.open = async (f) => {
            const h = await realOpen(f);
            opened = true;
            return h;
          };
          const r = await run(l.wt, name, hooks);
          expect(r.kind === 'ok' ? r.bytes.toString() : '').not.toContain(
            'outside-worktree-content',
          );
          expect(r.kind === 'ok' ? r.bytes.toString() : '').not.toContain('private-content');
        } finally {
          rmSync(l.root, { recursive: true, force: true });
        }
      });
    }
  }

  test('swap to the outside dir and back between open and the identity check is refused', async () => {
    const l = layout();
    try {
      // Opened while swapped-in, restored before the path is verified: the inode no longer matches.
      l.swapTo(l.outside);
      const r = await run(l.wt, 'result', {
        realpath: async (f) => {
          l.swapTo(null);
          return fsResultImageIo.realpath(f);
        },
      });
      expect(r).toEqual({ kind: 'not_found' });
    } finally {
      rmSync(l.root, { recursive: true, force: true });
    }
  });
});
