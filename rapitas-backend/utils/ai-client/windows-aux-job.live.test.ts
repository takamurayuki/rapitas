/** Real disposable process trees; no backend, DB, or unrelated PID is touched. */
import { expect, test, mock, afterAll } from 'bun:test';
import * as childProcess from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { observeProcess, createOwnershipRegistry } from './aux-cli-ownership';
import { createAuxCliRecovery } from './aux-cli-recovery';
import { observeWindowsAuxJob, requestWindowsAuxJobStop } from './windows-aux-job';
import { createWindowsAuxExecutionManager } from './windows-aux-execution';
import { AUX_JOB_LAUNCHER_NAME } from './windows-aux-job-binary';

// Records what the entry points start, then really starts it (captured before the mock).
const spawn = childProcess.spawn;
const started: string[] = [];
mock.module('child_process', () => ({
  ...childProcess,
  spawn: (...args: Parameters<typeof spawn>) => {
    started.push(String(args[0]));
    return spawn(...args);
  },
}));

for (const mode of ['root-exit', 'launcher-stop', 'recovered-job-stop', 'own-deadline'] as const) {
  test.skipIf(process.platform !== 'win32')(
    `private Windows job closes descendants: ${mode}`,
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'rapitas-aux-job-'));
      const fixture = join(directory, 'tree.cjs');
      const registryPath = join(directory, 'ownership.json');
      const registry = createOwnershipRegistry(registryPath);
      await writeFile(
        fixture,
        `
const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});
process.stdout.write(JSON.stringify({root:process.pid, child:child.pid})+'\\n');
process.stdin.once('data',()=>{ if(process.argv[2]==='root-exit') process.exit(7); });
setInterval(()=>{},1000);
`,
      );
      const manager = createWindowsAuxExecutionManager(registry);
      const launch = await manager.reserve(
        `"${process.execPath}" "${fixture}" ${mode}`,
        directory,
        {
          ...process.env,
          RAPITAS_AUX_AI_CLI_TIMEOUT_MS: mode === 'own-deadline' ? '12000' : '120000',
        },
      );
      const token = launch.token;
      expect((await registry.snapshot())[0].status).toBe('intent');
      const launcher = spawn(launch.command, launch.args, launch.options);
      const attached = launch.attach(launcher);
      void attached.catch(() => {}); // Awaited below after all event handlers have been installed.
      let errors = '';
      launcher.stderr.setEncoding('utf8');
      launcher.stderr.on('data', (chunk) => {
        errors += chunk;
      });
      const closed = new Promise<number | null>((resolve, reject) => {
        launcher.once('close', resolve);
        launcher.once('error', reject);
      });
      try {
        const pids = await new Promise<{ root: number; child: number }>((resolve, reject) => {
          let output = '';
          const timer = setTimeout(
            () => reject(new Error(`Launcher readiness timeout: ${errors}`)),
            12000,
          );
          launcher.stdout.setEncoding('utf8');
          launcher.stdout.on('data', (chunk) => {
            output += chunk;
            if (output.includes('\n')) {
              clearTimeout(timer);
              try {
                resolve(JSON.parse(output.split('\n')[0]));
              } catch (error) {
                reject(error);
              }
            }
          });
          void closed.then((code) => {
            clearTimeout(timer);
            reject(new Error(`Early exit ${code}: ${errors}`));
          }, reject);
        });
        const scope = await observeWindowsAuxJob(token);
        expect(scope.kind).toBe('present');
        if (scope.kind === 'present') expect(scope.activeProcesses).toBeGreaterThanOrEqual(3);
        expect(await observeProcess(pids.root)).toMatchObject({ kind: 'present' });
        expect(await observeProcess(pids.child)).toMatchObject({ kind: 'present' });
        await attached;
        // A new registry/recovery instance represents a backend restart: a live job blocks it.
        const reloaded = createOwnershipRegistry(registryPath);
        const recovery = createAuxCliRecovery(reloaded);
        await expect(recovery.assertReady()).rejects.toThrow('recovery pending');
        expect(await reloaded.snapshot()).toHaveLength(1);
        if (mode === 'root-exit') launcher.stdin.end('finish\n');
        else if (mode === 'launcher-stop') await launch.stop();
        else if (mode === 'recovered-job-stop')
          await requestWindowsAuxJobStop((await reloaded.snapshot())[0].executionToken);
        const code = await closed;
        if (mode === 'root-exit') expect(code).toBe(7);
        if (mode === 'own-deadline') expect(code).toBe(124);
        if (mode === 'root-exit') await launch.finish();
        expect(await observeProcess(pids.root)).toEqual({ kind: 'absent' });
        expect(await observeProcess(pids.child)).toEqual({ kind: 'absent' });
        expect(await observeWindowsAuxJob(token)).toEqual({ kind: 'absent' });
        await recovery.assertReady();
        expect(await reloaded.snapshot()).toEqual([]);
        if (mode === 'own-deadline') expect(errors).toContain('launcher deadline exceeded');
        else expect(errors).toBe('');
      } finally {
        if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
        await closed.catch(() => {});
        const cleanupDirectory = resolve(directory);
        if (
          dirname(cleanupDirectory) !== resolve(tmpdir()) ||
          !basename(cleanupDirectory).startsWith('rapitas-aux-job-')
        )
          throw new Error('Refusing cleanup outside this test temporary directory');
        await rm(cleanupDirectory, { recursive: true, force: true });
      }
    },
    25000,
  );
}

/** A CLI that leaves a descendant behind and answers in the shape each caller reads. */
const ENTRY_FIXTURE = `
const {spawn}=require('node:child_process');
const fs=require('node:fs');
process.stdin.resume();
process.stdin.on('end',()=>{
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});
  fs.writeFileSync(process.env.RAPITAS_AUX_TEST_PIDS,JSON.stringify({root:process.pid,child:child.pid}));
  if(process.argv.includes('stream-json'))
    console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'ok'}]}}));
  else console.log(JSON.stringify({result:'ok',usage:{input_tokens:1,output_tokens:1}}));
  process.exit(0);
});
`;

const prompt = [{ role: 'user' as const, content: 'normal' }];
const ENTRIES: Record<string, (cli: string, directory: string) => Promise<string>> = {
  'claude-cli-provider.ts': async () => {
    const { callClaudeCli } = await import('./claude-cli-provider');
    return (await callClaudeCli(undefined, prompt, undefined, 10)).content;
  },
  'claude-cli-stream.ts': async () => {
    const { callClaudeCliStream } = await import('./claude-cli-provider');
    return new Response(await callClaudeCliStream(undefined, prompt, undefined, 10)).text();
  },
  'codex-cli-runner.ts': async (cli, directory) => {
    const { runCodexProcess } = await import('./codex-cli-runner');
    const result = await runCodexProcess({
      codexPath: cli,
      args: [],
      cwd: directory,
      env: { ...process.env },
      stdin: 'normal',
      timeoutMs: 30000,
    });
    expect(result.code).toBe(0);
    return result.stdout;
  },
};

// One ownership ledger for the file, never the real one: the launch manager keeps
// the first directory it saw.
const entryData = mkdtempSync(join(tmpdir(), 'rapitas-aux-entry-data-'));
afterAll(() => rmSync(entryData, { recursive: true, force: true }));

for (const [entry, call] of Object.entries(ENTRIES)) {
  test.skipIf(process.platform !== 'win32')(
    `private Windows job closes descendants: from ${entry}`,
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'rapitas-aux-entry-'));
      const pidsPath = join(directory, 'pids.json');
      const cli = join(directory, 'fixture.cmd');
      const prior = {
        RAPITAS_DATA_DIR: process.env.RAPITAS_DATA_DIR,
        RAPITAS_AUX_TEST_PIDS: process.env.RAPITAS_AUX_TEST_PIDS,
      };
      process.env.RAPITAS_DATA_DIR = entryData;
      process.env.RAPITAS_AUX_TEST_PIDS = pidsPath;
      await writeFile(cli, `@echo off\r\n"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`);
      await writeFile(join(directory, 'fixture.cjs'), ENTRY_FIXTURE);
      mock.module('../common/cli-path-resolver', () => ({ getClaudePathAsync: async () => cli }));
      started.length = 0;
      try {
        expect(await call(cli, directory)).toContain('ok');
        expect(started.length).toBeGreaterThan(0);
        for (const command of started) expect(command.endsWith(AUX_JOB_LAUNCHER_NAME)).toBe(true);
        const pids = JSON.parse(await readFile(pidsPath, 'utf8'));
        expect(await observeProcess(pids.root)).toEqual({ kind: 'absent' });
        expect(await observeProcess(pids.child)).toEqual({ kind: 'absent' });
      } finally {
        for (const [key, value] of Object.entries(prior)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        const cleanupDirectory = resolve(directory);
        if (
          dirname(cleanupDirectory) !== resolve(tmpdir()) ||
          !basename(cleanupDirectory).startsWith('rapitas-aux-entry-')
        )
          throw new Error('Refusing cleanup outside this test temporary directory');
        await rm(cleanupDirectory, { recursive: true, force: true });
      }
    },
    60000,
  );
}
