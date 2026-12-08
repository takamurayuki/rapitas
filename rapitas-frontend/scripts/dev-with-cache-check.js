#!/usr/bin/env node
/**
 * dev-with-cache-check.js
 *
 * Automatically clears .next cache when package.json or pnpm-lock.yaml changes.
 * Prevents stale dependency issues after upgrades. When dev.js started it
 * (RAPITAS_DEV_OWNER), it also stops `next dev` and its workers once dev.js is
 * gone or its PID was reused (task 1575).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const vk = require('../../scripts/process-kill/verified-kill.cjs');

const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, '.next');

/**
 * The address the dev server binds.
 *
 * An IP literal, not `localhost` and not the wildcard — see the NOTE at the
 * `next dev` call for why the wildcard is unsafe here.
 */
const DEV_HOSTNAME = '127.0.0.1';
const TURBO_CACHE = path.join(ROOT, 'node_modules', '.cache');
const LOCK_FILE = path.join(ROOT, 'pnpm-lock.yaml');
const PACKAGE_JSON = path.join(ROOT, 'package.json');
const HASH_FILE = path.join(ROOT, 'node_modules', '.cache', '.deps-hash');

/**
 * Calculate hash of dependency files + inlined build-time env vars.
 *
 * NEXT_PUBLIC_* values get baked into compiled chunks at build time, but
 * Turbopack's persistent dev cache (.next/dev/cache/turbopack/) is keyed on
 * SOURCE content, not on these env vars — so when the parent process (e.g.
 * rapitas-desktop's dev.js, which injects NEXT_PUBLIC_API_BASE_URL) changes
 * one of these values without touching any source file, a plain restart
 * silently keeps serving the OLD baked-in value from cache. This bit us
 * directly: dev.js switched NEXT_PUBLIC_API_BASE_URL between 127.0.0.1 and
 * localhost, the app was fully restarted, and the browser kept using the
 * stale host for a long time after. Folding these vars into the hash makes a
 * value change look like a dependency change, forcing the cache clear below.
 */
const INLINED_ENV_VARS = ['NEXT_PUBLIC_API_BASE_URL'];

function calculateDepsHash() {
  const lockContent = fs.existsSync(LOCK_FILE) ? fs.readFileSync(LOCK_FILE, 'utf8') : '';
  const pkgContent = fs.existsSync(PACKAGE_JSON) ? fs.readFileSync(PACKAGE_JSON, 'utf8') : '';
  const envContent = INLINED_ENV_VARS.map((name) => `${name}=${process.env[name] || ''}`).join(
    '\n',
  );

  return crypto
    .createHash('sha256')
    .update(lockContent + pkgContent + envContent)
    .digest('hex');
}

/**
 * Get stored hash from previous run
 */
function getStoredHash() {
  try {
    if (fs.existsSync(HASH_FILE)) {
      return fs.readFileSync(HASH_FILE, 'utf8').trim();
    }
  } catch (err) {
    // Ignore errors
  }
  return null;
}

/**
 * Store current hash
 */
function storeHash(hash) {
  const cacheDir = path.dirname(HASH_FILE);
  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }
  fs.writeFileSync(HASH_FILE, hash, 'utf8');
}

/**
 * Clear .next and Turbopack cache
 */
function clearNextCache() {
  let cleared = false;

  // Clear .next directory
  if (fs.existsSync(CACHE_DIR)) {
    console.log('🧹 Clearing .next cache...');
    try {
      fs.rmSync(CACHE_DIR, { recursive: true, force: true });
      cleared = true;
    } catch (err) {
      console.warn('⚠ Failed to clear .next cache:', err.message);
    }
  }

  // Clear Turbopack cache
  if (fs.existsSync(TURBO_CACHE)) {
    console.log('🧹 Clearing Turbopack cache...');
    try {
      // Clear only Turbopack/Next.js related caches, preserve deps-hash
      // Read and treat a missing file as "no cached hash", rather than
      // checking first: the cache is being cleared concurrently right here,
      // so the file can disappear between the check and the read.
      let hashFileBackup = null;
      try {
        hashFileBackup = fs.readFileSync(HASH_FILE, 'utf8');
      } catch {
        // no cached hash yet
      }

      fs.rmSync(TURBO_CACHE, { recursive: true, force: true });

      // Restore hash file
      if (hashFileBackup) {
        // mkdirSync with recursive is already a no-op for an existing
        // directory, so the existsSync only added a window between the two.
        fs.mkdirSync(path.dirname(HASH_FILE), { recursive: true });
        fs.writeFileSync(HASH_FILE, hashFileBackup, 'utf8');
      }
      cleared = true;
    } catch (err) {
      console.warn('⚠ Failed to clear Turbopack cache:', err.message);
    }
  }

  if (cleared) {
    console.log('✓ Cache cleared successfully');
  }
}

/**
 * Main logic
 */
function main() {
  const currentHash = calculateDepsHash();
  const storedHash = getStoredHash();

  // Force cache clear on first run or when dependencies change
  const forceClean = process.env.FORCE_CLEAN === 'true';

  if (forceClean || currentHash !== storedHash) {
    if (forceClean) {
      console.log('🔄 Force cleaning cache (FORCE_CLEAN=true)...');
    } else {
      console.log('🔄 Dependency changes detected...');
    }
    clearNextCache();
    storeHash(currentHash);
  } else {
    console.log('✓ No dependency changes detected. Using existing cache.');
  }

  // Start Next.js dev server
  console.log('🚀 Starting Next.js dev server...\n');
  // Read and remove the owner first so `next dev` and its workers do not inherit it.
  const owner = vk.takeOwnerFromEnv(process.env);
  {
    // NOTE: --hostname is not optional. Without it Next binds the wildcard
    // [::]:3000, and on Windows a LATER address-specific bind to
    // 127.0.0.1:3000 by another program wins for that address while our
    // wildcard socket stays open — so nothing reports a conflict and every
    // loopback request reaches the other program. That happened on
    // 2026-10-29: another project's Rails dev server took both loopback
    // addresses and its pages were served inside the rapitas window.
    // Holding the literal address ourselves means whoever comes second
    // gets the EADDRINUSE instead of silently stealing the port. The
    // backend has bound 127.0.0.1:3001 this way since the 2026-07
    // takeover, and every client in this repo addresses the IP literal.
    // NOTE: spawn, not execSync: execSync blocked the event loop, so no timer
    // (the owner watch) could run while next dev was up.
    const child = spawn(`next dev --hostname ${DEV_HOSTNAME}`, {
      stdio: 'inherit',
      cwd: ROOT,
      shell: true,
    });
    vk.recordSpawnIdentity(child);
    child.on('error', () => process.exit(1));
    child.on('exit', (code) => process.exit(code ?? 1));
    if (owner) watchOwnerAndCleanup({ owner });
  }
}

/**
 * Watch the owning dev.js; when it is gone, kill this wrapper's descendants
 * (next dev, postcss workers) by identity and exit.
 *
 * @param {object} opts - Options / オプション
 * @param {{pid: number, birth: string}} opts.owner - Owner identity / 持ち主
 * @param {object} [deps] - Injectable reader, kill, scheduler, exit / 注入
 * @returns {{tick: () => Promise<void>, stop: () => void}} Watch handle / 見張りの操作
 */
function watchOwnerAndCleanup(opts, deps = {}) {
  const d = {
    readIdentity: vk.readIdentity,
    isAlive: vk.probePidAlive,
    readTableSync: () => vk.readTableSync({ withPort: true, timeoutMs: 8000 }),
    killSync: (req) => vk.verifiedKillSync(req),
    auditUnavailable: (table) =>
      vk.verifiedKillSync({
        targets: [],
        table,
        requirePortOwners: true,
        source: 'frontend:owner-exit',
        reason: '3001 の待受所有者を確認できません',
      }),
    exit: (code) => process.exit(code),
    schedule: undefined,
    ...deps,
  };
  return vk.createOwnerWatch({
    owner: opts.owner,
    readIdentity: d.readIdentity,
    // NOTE: one-shot PowerShell per tick cost ~0.8 s CPU every 10 s; the OS
    // probe answers most ticks (2026-12-07 CPU reduction).
    isAlive: d.isAlive,
    schedule: d.schedule,
    onGone: (reason) => {
      const deadlineMs = Date.now() + 8000;
      let table;
      try {
        table = d.readTableSync();
      } catch {
        table = undefined;
      }
      if (!vk.knownPortOwners(table)) {
        d.auditUnavailable(table);
        return;
      }
      console.warn(`[dev-with-cache-check] owning dev.js is gone (${reason}); stopping next dev`);
      const targets = vk
        .listDescendants(table.rows, process.pid)
        .filter((t) => !table.portOwners.includes(t.pid))
        .map((t) => ({ ...t, spec: 'descendant' }));
      if (targets.length > 0) {
        d.killSync({
          targets,
          strictBirth: true,
          requirePortOwners: true,
          deadlineMs,
          source: 'frontend:owner-exit',
          reason: `owning dev.js is gone (${reason})`,
          timeoutMs: 8000,
        });
      }
      d.exit(1);
    },
  });
}

module.exports = { watchOwnerAndCleanup };

if (require.main === module) main();
