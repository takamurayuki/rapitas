/**
 * cpu-profile routes
 *
 * GET /cpu-profile?seconds=N — an operator-only CPU profile of this running
 * backend, taken synchronously for 1..25 seconds. Thin layer: the profiling
 * lives in services/system/cpu-profile.
 *
 * Restricted to the operator header AND a direct loopback socket: the
 * mobile-link relay forwards X-Rapitas-Source unchanged, so the header alone
 * would let a paired phone in, and the report exposes internal function
 * names and file paths and costs CPU while it runs.
 */
import { Elysia } from 'elysia';
import { humanSourceLabel } from '../../../utils/common/human-source';
import {
  createCpuProfiler,
  CpuProfileBusyError,
  type CpuProfileReport,
} from '../../../services/system/cpu-profile/cpu-profiler';
import { getRequestPeer } from '../../../services/system/cpu-profile/request-peer';

/** Longest profile; kept under the 30s idle timeout (config/server-timeouts.ts). */
export const MAX_PROFILE_SECONDS = 25;

const OPERATOR_ONLY: Readonly<Record<string, string>> = { operator: 'operator' };
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** Headers a proxy or tunnel adds; their presence means the caller is not local. */
const FORWARDING_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host'];

/** Collaborators; tests inject a fake profiler and peer instead of mock.module. */
export interface CpuProfileRouteDeps {
  profile?: (seconds: number) => Promise<CpuProfileReport>;
  peerOf?: (request: Request) => string | null;
}

/**
 * Parse `seconds` from the raw query before any number conversion, so values
 * like `5abc`, `5e2` or `1.5` cannot slip through a parseInt-then-check.
 *
 * @param url - Request URL / リクエストURL
 * @returns Seconds in 1..MAX, or null when invalid / 秒数、不正なら null
 */
export function parseProfileSeconds(url: string): number | null {
  const values = new URL(url).searchParams.getAll('seconds');
  if (values.length !== 1 || !/^[1-9]\d?$/.test(values[0])) return null;
  const n = Number(values[0]);
  return n <= MAX_PROFILE_SECONDS ? n : null;
}

function isLocalOperator(request: Request, peer: string | null): boolean {
  if (!humanSourceLabel(request.headers.get('x-rapitas-source'), OPERATOR_ONLY)) return false;
  // Unknown peer fails closed: a request that did not come through the
  // listening front door (e.g. the mobile-link relay) has none.
  if (!peer || !LOOPBACK.has(peer)) return false;
  return FORWARDING_HEADERS.every((h) => !request.headers.get(h));
}

/**
 * Build the CPU profile router.
 *
 * @param deps - Profiler and peer lookup overrides / 依存の差し替え
 * @returns Elysia router / ルーター
 */
export function createCpuProfileRoutes(deps: CpuProfileRouteDeps = {}) {
  const profile = deps.profile ?? createCpuProfiler().profile;
  const peerOf = deps.peerOf ?? getRequestPeer;

  return new Elysia().get('/cpu-profile', async ({ request, set }) => {
    if (!isLocalOperator(request, peerOf(request))) {
      set.status = 403;
      return {
        error: 'operator-only: send X-Rapitas-Source: operator from a direct loopback connection',
      };
    }
    const seconds = parseProfileSeconds(request.url);
    if (seconds === null) {
      set.status = 400;
      return { error: `seconds must be a single integer from 1 to ${MAX_PROFILE_SECONDS}` };
    }
    try {
      return await profile(seconds);
    } catch (err) {
      if (err instanceof CpuProfileBusyError) {
        set.status = 409;
        return { error: err.message };
      }
      set.status = 503;
      return { error: `profile failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  });
}

export const cpuProfileRoutes = createCpuProfileRoutes();

export default cpuProfileRoutes;
