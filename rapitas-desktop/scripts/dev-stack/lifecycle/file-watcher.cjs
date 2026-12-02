'use strict';
/**
 * lifecycle/file-watcher
 *
 * Watches the backend's sources under --watch and restarts the backend on a
 * change, deferring while an agent runs. How the backend restarts belongs to
 * dev-stack/backend/.
 */
const path = require('path');
const sharedFs = require('fs');

/**
 * @param {object} deps - state (dev.js's backendState: isHotRestarting,
 *   lastRestartCompletedAt), backendDir, isAgentExecutionActive,
 *   restartBackend, hotRestartBackend, and the test-only override fs /
 *   バックエンドの状態・場所・エージェント実行確認・再起動・テスト用の差し替え
 * @returns {object} startFileWatcher, closeFileWatchers / 監視の開始と終了
 */
function createFileWatcher(deps) {
  const { state, backendDir, isAgentExecutionActive, restartBackend, hotRestartBackend } = deps;
  const fs = deps.fs || sharedFs;
  let fileWatchers = [];

  /**
   * バックエンドの .ts ファイル変更を監視し、変更検出時にホットリスタートを実行する
   * schema.prisma の変更時はDB同期付きの完全リスタートを実行する
   */
  function startFileWatcher() {
    const watchDirs = [
      'index.ts',
      'services',
      'utils',
      'routes',
      'config',
      'middleware',
      'schemas',
      'types',
    ];

    let debounceTimer = null;
    let pendingPrismaRestart = false;

    let pendingChanges = [];

    // 延期リスタート管理
    let hasDeferredChanges = false;
    let deferredPrismaChange = false;
    let deferredFiles = [];
    let deferCheckInterval = null;

    function startDeferredCheckInterval() {
      if (deferCheckInterval) return;
      deferCheckInterval = setInterval(async () => {
        if (!hasDeferredChanges) {
          clearInterval(deferCheckInterval);
          deferCheckInterval = null;
          return;
        }
        const agentActive = await isAgentExecutionActive();
        if (!agentActive) {
          clearInterval(deferCheckInterval);
          deferCheckInterval = null;
          const uniqueFiles = [...new Set(deferredFiles)].join(', ');
          console.log(`\n🔄 Agent finished. Applying deferred changes: ${uniqueFiles}`);
          const needsPrismaRestart = deferredPrismaChange;
          hasDeferredChanges = false;
          deferredPrismaChange = false;
          deferredFiles = [];
          if (needsPrismaRestart) {
            console.log('  Prisma schema changed, performing full restart with DB sync...');
            await restartBackend().catch((err) => {
              console.error('❌ Full restart failed:', err.message || err);
            });
          } else {
            await hotRestartBackend();
          }
        }
      }, 5000);
    }

    function handleChange(filename) {
      if (!filename) return;
      // リスタート中 or クールダウン中（3秒）はイベントを無視
      if (state.isHotRestarting) return;
      if (Date.now() - state.lastRestartCompletedAt < 3000) return;
      // NOTE: fs.watch on Windows returns backslash-separated paths; normalize before matching.
      const normalized = filename.replace(/\\/g, '/');
      // NOTE: Covers prismaSchemaFolder layout (schema/*.prisma).
      // `startsWith('schema.desktop/')` excludes re-generated files written during restart,
      // which would otherwise trigger an infinite restart loop.
      const isPrismaSchemaChange =
        normalized.endsWith('.prisma') && !normalized.startsWith('schema.desktop/');
      if (isPrismaSchemaChange) {
        pendingPrismaRestart = true;
      }
      // .ts ファイルまたは prisma schema のみ対象
      if (!filename.endsWith('.ts') && !isPrismaSchemaChange) {
        return;
      }
      pendingChanges.push(filename);
      // デバウンス: 500ms以内の連続変更をまとめる
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        debounceTimer = null;
        const changes = [...pendingChanges];
        pendingChanges = [];
        const uniqueFiles = [...new Set(changes)].join(', ');
        console.log(`\n📁 File change detected: ${uniqueFiles}`);

        // エージェント実行中はリスタートを延期し、完了後に自動リスタート
        const agentActive = await isAgentExecutionActive();
        if (agentActive) {
          hasDeferredChanges = true;
          if (pendingPrismaRestart) deferredPrismaChange = true;
          deferredFiles.push(...changes);
          pendingPrismaRestart = false;
          console.log(
            `  ⏸️  Agent active, deferring restart (${deferredFiles.length} files queued)`,
          );
          startDeferredCheckInterval();
          return;
        }

        if (pendingPrismaRestart) {
          pendingPrismaRestart = false;
          console.log('  Prisma schema changed, performing full restart with DB sync...');
          await restartBackend().catch((err) => {
            console.error('❌ Full restart failed:', err.message || err);
          });
        } else {
          await hotRestartBackend();
        }
      }, 500);
    }

    // 各ディレクトリ/ファイルを監視
    for (const target of watchDirs) {
      const fullPath = path.join(backendDir, target);
      if (!fs.existsSync(fullPath)) continue;

      try {
        const stat = fs.statSync(fullPath);
        const options = stat.isDirectory() ? { recursive: true } : {};

        const watcher = fs.watch(fullPath, options, (eventType, filename) => {
          // ディレクトリの場合はfilename付き、ファイルの場合はtarget自体
          const changedFile = filename || target;
          handleChange(changedFile);
        });

        watcher.on('error', (err) => {
          console.error(`  File watcher error for ${target}:`, err.message);
        });

        fileWatchers.push(watcher);
      } catch (err) {
        console.warn(`  Could not watch ${target}: ${err.message}`);
      }
    }

    // prisma ディレクトリも監視
    const prismaDir = path.join(backendDir, 'prisma');
    if (fs.existsSync(prismaDir)) {
      try {
        const watcher = fs.watch(prismaDir, { recursive: true }, (eventType, filename) => {
          if (filename) handleChange(filename);
        });
        watcher.on('error', (err) => {
          console.error(`  File watcher error for prisma/:`, err.message);
        });
        fileWatchers.push(watcher);
      } catch (err) {
        console.warn(`  Could not watch prisma/: ${err.message}`);
      }
    }

    console.log(`📂 File watcher started (watching ${fileWatchers.length} targets in backend)`);
  }

  /** Closes every watcher before a cleanup, so no change restarts mid-way. */
  function closeFileWatchers() {
    for (const watcher of fileWatchers) {
      try {
        watcher.close();
      } catch {}
    }
    fileWatchers = [];
  }

  return { startFileWatcher, closeFileWatchers };
}

module.exports = { createFileWatcher };
