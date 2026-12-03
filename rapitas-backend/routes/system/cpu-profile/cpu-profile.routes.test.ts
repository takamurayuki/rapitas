/**
 * cpu-profile.routes tests
 *
 * Pins who may take a CPU profile (operator header AND a direct loopback
 * socket) and which durations are accepted, and that the real front door
 * records the socket peer the route reads.
 */
import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { wrapAppWithWorkspaceScope } from '../../../services/tenancy/workspace-request-wrapper';
import type { CpuProfileReport } from '../../../services/system/cpu-profile/cpu-profiler';
import { CpuProfileBusyError } from '../../../services/system/cpu-profile/cpu-profiler';
import { createCpuProfileRoutes, type CpuProfileRouteDeps } from './cpu-profile.routes';

const REPORT = { pid: 1, seconds: 1 } as unknown as CpuProfileReport;

function setup(over: Partial<CpuProfileRouteDeps> = {}) {
  const calls: number[] = [];
  const deps: CpuProfileRouteDeps = {
    profile: async (s) => {
      calls.push(s);
      return { ...REPORT, seconds: s };
    },
    peerOf: () => '127.0.0.1',
    ...over,
  };
  const app = new Elysia().use(createCpuProfileRoutes(deps));
  const call = (
    query: string,
    headers: Record<string, string> = { 'x-rapitas-source': 'operator' },
  ) => app.handle(new Request(`http://localhost/cpu-profile${query}`, { headers }));
  return { calls, call };
}

describe('who may call', () => {
  test('operator from loopback gets the report', async () => {
    const { calls, call } = setup();
    const res = await call('?seconds=3');
    expect(res.status).toBe(200);
    expect((await res.json()).seconds).toBe(3);
    expect(calls).toEqual([3]);
  });

  test.each([
    ['no header', {}],
    ['ui', { 'x-rapitas-source': 'ui' }],
    ['agent', { 'x-rapitas-source': 'agent' }],
    ['constructor', { 'x-rapitas-source': 'constructor' }],
    [
      'operator behind x-forwarded-for',
      { 'x-rapitas-source': 'operator', 'x-forwarded-for': '1.2.3.4' },
    ],
    ['operator behind forwarded', { 'x-rapitas-source': 'operator', forwarded: 'for=1.2.3.4' }],
    ['operator behind x-real-ip', { 'x-rapitas-source': 'operator', 'x-real-ip': '1.2.3.4' }],
    [
      'operator behind x-forwarded-host',
      { 'x-rapitas-source': 'operator', 'x-forwarded-host': 'a' },
    ],
  ])('%s is refused with 403 and no sampling', async (_label, headers) => {
    const { calls, call } = setup();
    const res = await call('?seconds=3', headers as Record<string, string>);
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  test.each([
    ['a LAN address', '192.168.1.5'],
    ['an unknown peer', null],
  ])('operator from %s is refused', async (_label, peer) => {
    const { calls, call } = setup({ peerOf: () => peer });
    expect((await call('?seconds=3')).status).toBe(403);
    expect(calls).toEqual([]);
  });

  test('the refusal comes before duration validation', async () => {
    const { call } = setup();
    expect((await call('?seconds=999', {})).status).toBe(403);
  });
});

describe('duration', () => {
  test.each(['1', '25'])('accepts %s', async (s) => {
    const { calls, call } = setup();
    expect((await call(`?seconds=${s}`)).status).toBe(200);
    expect(calls).toEqual([Number(s)]);
  });

  test.each([
    '',
    '?seconds=',
    '?seconds=0',
    '?seconds=26',
    '?seconds=-1',
    '?seconds=1.5',
    '?seconds=5abc',
    '?seconds=5e2',
    '?seconds=05',
    '?seconds=1&seconds=2',
    '?seconds=%201',
  ])('rejects %p with 400 and no sampling', async (q) => {
    const { calls, call } = setup();
    expect((await call(q)).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe('profiler outcomes', () => {
  test('a running profile answers 409', async () => {
    const { call } = setup({
      profile: async () => {
        throw new CpuProfileBusyError();
      },
    });
    expect((await call('?seconds=1')).status).toBe(409);
  });

  test('a profiler failure answers 503', async () => {
    const { call } = setup({
      profile: async () => {
        throw new Error('inspector down');
      },
    });
    const res = await call('?seconds=1');
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain('inspector down');
  });
});

describe('through the real front door', () => {
  test('a loopback socket is recorded and the operator is let in; the inner app alone refuses', async () => {
    const calls: number[] = [];
    const inner = new Elysia().use(
      createCpuProfileRoutes({
        profile: async (s) => {
          calls.push(s);
          return { ...REPORT, seconds: s };
        },
      }),
    );
    const listener = wrapAppWithWorkspaceScope(inner).listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const port = listener.server!.port;
      const headers = { 'x-rapitas-source': 'operator' };
      const ok = await fetch(`http://127.0.0.1:${port}/cpu-profile?seconds=1`, { headers });
      expect(ok.status).toBe(200);
      const none = await fetch(`http://127.0.0.1:${port}/cpu-profile?seconds=1`);
      expect(none.status).toBe(403);
      // A request handed straight to the inner app (the mobile-link relay path)
      // carries no recorded peer and must fail closed.
      const direct = await inner.handle(
        new Request('http://localhost/cpu-profile?seconds=1', { headers }),
      );
      expect(direct.status).toBe(403);
      expect(calls).toEqual([1]);
    } finally {
      await listener.stop(true);
    }
  });
});
