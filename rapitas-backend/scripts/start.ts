#!/usr/bin/env bun
/**
 * Production Server Script with Dynamic Port Selection
 *
 * Automatically finds an available port if the default port is in use.
 * Used for production deployments where port conflicts may occur.
 */

import { spawn } from 'bun';
import { resolve } from 'path';
import { readFileSync, existsSync } from 'fs';
import { createLogger } from '../config/logger';
import { findAvailablePort } from '../utils/common/find-port';
import { killProcessesOnPort } from './dev/port-utils';

const pinoLog = createLogger('start');
const log = {
  info: (msg: string) => pinoLog.info(msg),
  success: (msg: string) => pinoLog.info(msg),
  warn: (msg: string) => pinoLog.warn(msg),
  error: (msg: string) => pinoLog.error(msg),
};

const ROOT_DIR = resolve(import.meta.dir, '..');
const INDEX_FILE = resolve(ROOT_DIR, 'index.ts');
const ENV_FILE = resolve(ROOT_DIR, '.env');
const DEFAULT_PORT = parseInt(process.env.PORT || '3001', 10);

/** Loads .env file and sets environment variables. */
function loadEnvFile() {
  if (existsSync(ENV_FILE)) {
    const envContent = readFileSync(ENV_FILE, 'utf-8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const [key, ...valueParts] = trimmed.split('=');
        if (key && valueParts.length > 0) {
          const value = valueParts.join('=').trim();
          // Do not overwrite existing environment variables
          if (!process.env[key]) {
            process.env[key] = value.replace(/^["']|["']$/g, '');
          }
        }
      }
    }
    log.info('Loaded environment variables from .env');
  }
}

// NOTE: The port cleanup now lives only in ./dev/port-utils, which stops the
// holders through the identity-verified kill (task 1575); this file had a copy.

async function main() {
  loadEnvFile();

  pinoLog.info('╔════════════════════════════════════════════╗');
  pinoLog.info('║     Rapitas Backend Production Server      ║');
  pinoLog.info('╚════════════════════════════════════════════╝');

  // Find an available port
  let serverPort: number;
  try {
    log.info(`Checking port availability starting from ${DEFAULT_PORT}...`);
    serverPort = await findAvailablePort(DEFAULT_PORT);

    if (serverPort !== DEFAULT_PORT) {
      log.warn(`Port ${DEFAULT_PORT} is in use. Using port ${serverPort} instead.`);
    } else {
      log.info(`Using default port ${serverPort}`);
    }

    // Clean up any existing processes on the selected port
    await killProcessesOnPort(serverPort);
  } catch (error) {
    log.error(`Failed to find available port: ${error}`);
    process.exit(1);
  }

  // Start the production server
  log.info('Starting production server...');
  const serverProcess = spawn({
    cmd: ['bun', 'run', INDEX_FILE],
    cwd: ROOT_DIR,
    stdio: ['inherit', 'inherit', 'inherit'],
    env: { ...process.env, FORCE_COLOR: '1', PORT: serverPort.toString() },
  });

  log.success(`Production server started (http://localhost:${serverPort})`);

  // Handle graceful shutdown
  const cleanup = async (signal: string) => {
    log.info(`Received ${signal}, shutting down...`);

    if (serverProcess) {
      try {
        serverProcess.kill();
        await serverProcess.exited;
        log.success('Server process terminated');
      } catch (error) {
        log.error(`Server termination error: ${error}`);
      }
    }

    process.exit(0);
  };

  process.on('SIGINT', () => cleanup('SIGINT'));
  process.on('SIGTERM', () => cleanup('SIGTERM'));

  // Wait for the server process to exit
  await serverProcess.exited;
}

main().catch((error) => {
  log.error(`Startup error: ${error}`);
  process.exit(1);
});
