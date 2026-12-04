/**
 * request-peer tests
 *
 * A peer is readable only for the exact Request object it was recorded on,
 * and an unknown address records nothing (so the route fails closed).
 */
import { describe, expect, test } from 'bun:test';
import { getRequestPeer, recordRequestPeer } from './request-peer';

describe('request-peer', () => {
  test('returns the address recorded for the same request', () => {
    const req = new Request('http://localhost/x');
    recordRequestPeer(req, '127.0.0.1');
    expect(getRequestPeer(req)).toBe('127.0.0.1');
  });

  test('a different Request object with the same URL has no peer', () => {
    recordRequestPeer(new Request('http://localhost/x'), '127.0.0.1');
    expect(getRequestPeer(new Request('http://localhost/x'))).toBeNull();
  });

  test.each([null, undefined, ''])('records nothing for %p', (address) => {
    const req = new Request('http://localhost/x');
    recordRequestPeer(req, address);
    expect(getRequestPeer(req)).toBeNull();
  });

  test('a later record for the same request replaces the earlier one', () => {
    const req = new Request('http://localhost/x');
    recordRequestPeer(req, '127.0.0.1');
    recordRequestPeer(req, '::1');
    expect(getRequestPeer(req)).toBe('::1');
  });
});
