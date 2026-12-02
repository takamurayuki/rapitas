'use strict';
/**
 * port-query
 *
 * dev.js's read-only port and process questions (netstat, tasklist, HTTP), and
 * the shutdown request to a backend. Stops no process by itself.
 */
const { execSync } = require('child_process');

/**
 * netstat でポートが LISTEN 状態のプロセスが存在するかチェック
 *
 * NOTE: 起動・停止・再起動の経路専用の同期版。exit ハンドラは非同期の接続確認を
 * 待てず、接続を受け付けないゴーストソケットも LISTEN 行には残る。
 */
function hasListenEntry(port) {
  try {
    const result = execSync(`netstat -aon | findstr ":${port} " | findstr "LISTEN"`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * LISTEN状態のプロセスのPIDを取得する（有効なPID > 0のみ）
 * @returns {Set<number>} LISTEN状態のPIDセット
 */
function getListeningPids(port) {
  const pids = new Set();
  try {
    const result = execSync(`netstat -aon | findstr ":${port} " | findstr "LISTEN"`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of result.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      const pid = parseInt(parts[parts.length - 1]);
      // netstatに表示されていても実際に存在しないプロセス（ゾンビ）は除外
      if (pid && pid > 0 && isProcessRunning(pid)) {
        pids.add(pid);
      }
    }
  } catch {
    // findstr でヒットしなければ空
  }
  return pids;
}

/**
 * プロセスが実際に存在するかチェックする
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessRunning(pid) {
  try {
    const result = execSync(`tasklist /FI "PID eq ${pid}" /NH`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // 「情報: 指定された条件に一致するタスクは実行されていません。」または英語版
    if (result.includes('INFO:') || result.includes('No tasks') || result.includes('情報:')) {
      return false;
    }
    return result.includes(String(pid));
  } catch {
    return false;
  }
}

/**
 * 指定ポートを使用しているすべてのプロセスのPIDを取得する
 * LISTEN状態だけでなく、ESTABLISHED/TIME_WAIT等も含めて検出する
 * @param {number} port
 * @returns {Set<number>} PIDのセット
 */
function getProcessesOnPort(port) {
  const pids = new Set();
  try {
    const result = execSync(`netstat -aon | findstr ":${port} "`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of result.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      const pid = parseInt(parts[parts.length - 1]);
      if (pid && pid > 0) pids.add(pid);
    }
  } catch {
    // netstat でヒットしなければ空
  }
  return pids;
}

/**
 * ポートが解放されるまでポーリングで待機する
 */
function waitForPortRelease(port, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const startTime = Date.now();
    function check() {
      if (!hasListenEntry(port)) {
        resolve();
      } else if (Date.now() - startTime > timeoutMs) {
        reject(new Error(`Port ${port} still occupied`));
      } else {
        setTimeout(check, 500);
      }
    }
    check();
  });
}

/**
 * バックエンド起動後にヘルスチェックを行い、実際にリクエストが処理できるか確認する
 * ゾンビソケットが残っていて接続が死んだソケットにルーティングされる場合を検出する
 * @param {number} port
 * @param {number} timeoutMs タイムアウト（ミリ秒）
 * @returns {Promise<boolean>} バックエンドが応答したか
 */
async function waitForBackendReady(port, timeoutMs = 30000) {
  const http = require('http');
  const startTime = Date.now();
  const pollInterval = 500;

  // Brief grace before the first poll so we don't race the listener opening.
  // Polling fails fast (ECONNREFUSED) on a miss, so readiness is detected as
  // soon as the backend is up — no fixed 2s floor on every start.
  await new Promise((resolve) => setTimeout(resolve, 300));

  while (Date.now() - startTime < timeoutMs) {
    try {
      const ok = await new Promise((resolve) => {
        const req = http.get(
          {
            hostname: '127.0.0.1', // IPv4明示（IPv6ゾンビソケット回避）
            port: port,
            path: '/tasks?limit=1',
            timeout: 5000,
          },
          (res) => {
            let body = '';
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => {
              resolve(res.statusCode >= 200 && res.statusCode < 500);
            });
          },
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
      });
      if (ok) {
        console.log(`  ✅ Backend health check passed (http://127.0.0.1:${port}/tasks)`);
        return true;
      }
    } catch {
      // リトライ
    }
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }

  console.log(`  ⚠️  Backend health check timed out after ${timeoutMs / 1000}s`);
  return false;
}

/**
 * curl を使用して同期的にグレースフルシャットダウンを要求する
 * cleanupSync（同期的なクリーンアップ）から呼び出すために使用
 * @param {number} port
 * @returns {boolean} リクエストが成功したか
 */
function tryGracefulShutdownSync(port) {
  try {
    execSync(
      `curl -s -X POST -H "Content-Type: application/json" --connect-timeout 2 --max-time 3 http://localhost:${port}/agents/shutdown`,
      { stdio: 'pipe', timeout: 5000 },
    );
    console.log(`  Graceful shutdown requested on port ${port} via curl.`);
    return true;
  } catch {
    // curl が使えないか、リクエストが失敗した場合はNode.js one-linerを試行
    try {
      execSync(
        `node -e "const h=require('http');const r=h.request({hostname:'127.0.0.1',port:${port},path:'/agents/shutdown',method:'POST',headers:{'Content-Type':'application/json'},timeout:3000},()=>process.exit(0));r.on('error',()=>process.exit(0));r.on('timeout',()=>{r.destroy();process.exit(0)});r.end()"`,
        { stdio: 'pipe', timeout: 5000 },
      );
      console.log(`  Graceful shutdown requested on port ${port} via node.`);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * HTTPリクエスト（非同期）でバックエンドのグレースフルシャットダウンを試行する
 * ensurePortAvailable（非同期なポート確保）から呼び出すために使用
 */
async function tryGracefulShutdownViaHttp(port) {
  try {
    const http = require('http');
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: port,
          path: '/agents/shutdown',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          timeout: 5000,
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            console.log(
              `  Graceful shutdown requested on port ${port} (status: ${res.statusCode})`,
            );
            resolve(data);
          });
          res.on('error', () => resolve(data)); // レスポンスエラーは無視
        },
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('timeout'));
      });
      req.end();
    });
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  hasListenEntry,
  getListeningPids,
  isProcessRunning,
  getProcessesOnPort,
  waitForPortRelease,
  waitForBackendReady,
  tryGracefulShutdownSync,
  tryGracefulShutdownViaHttp,
};
