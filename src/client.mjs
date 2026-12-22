import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { executeBridgeAction, isProcessAlive, readDaemonInfo } from './daemon.mjs';
import { BridgeStore } from './store.mjs';
import { getDbPath } from './paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_BIN = path.resolve(__dirname, '..', 'bin', 'bridge.mjs');

/**
 * Lightweight broker client with automatic detached daemon startup and
 * seamless direct-SQLite fallback when running inside restricted sandboxes.
 */
export class BridgeClient {
  constructor({
    autoStartDaemon = true,
    allowDirectFallback = true,
    dbPath = null,
    daemonInfo = null,
  } = {}) {
    this.autoStartDaemon = autoStartDaemon;
    this.allowDirectFallback = allowDirectFallback;
    this.dbPath = dbPath;
    this.explicitDaemonInfo = daemonInfo;
    this._localStore = null;
  }

  _getStore() {
    if (!this._localStore) {
      this._localStore = new BridgeStore(this.dbPath || getDbPath());
    }
    return this._localStore;
  }

  close() {
    if (this._localStore) {
      this._localStore.close();
      this._localStore = null;
    }
  }

  async _getHealthyDaemon() {
    const info = this.explicitDaemonInfo || readDaemonInfo();
    if (info && (this.explicitDaemonInfo || isProcessAlive(info.pid))) {
      const ok = await pingHealth(info.host || '127.0.0.1', info.port, 350);
      if (ok) return info;
    }

    if (!this.autoStartDaemon || this.explicitDaemonInfo) {
      return null;
    }

    try {
      const child = spawn(process.execPath, [BRIDGE_BIN, 'daemon'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
        windowsHide: true,
      });
      child.unref();

      // Poll up to ~1.5s for daemon.json & health
      for (let i = 0; i < 15; i++) {
        await sleep(100);
        const started = readDaemonInfo();
        if (started && isProcessAlive(started.pid)) {
          const ok = await pingHealth(started.host || '127.0.0.1', started.port, 250);
          if (ok) return started;
        }
      }
    } catch {
      // fall through to direct SQLite
    }
    return null;
  }

  async call(action, params = {}) {
    const daemon = await this._getHealthyDaemon();
    if (daemon) {
      try {
        const res = await httpPostJson(
          daemon.host || '127.0.0.1',
          daemon.port,
          '/rpc',
          { action, params },
          daemon.token,
          10000,
        );
        if (res.ok) return res.result;
        const err = new Error(res.error || `RPC ${action} failed`);
        err.code = res.code;
        throw err;
      } catch (err) {
        if (err.code && !['ECONNREFUSED', 'EPERM', 'EACCES', 'ETIMEDOUT'].includes(err.code)) {
          throw err;
        }
        // Network blocked or daemon disappeared -> fall back below
      }
    }

    if (!this.allowDirectFallback) {
      throw new Error(`Bridge daemon unreachable for action "${action}".`);
    }
    return executeBridgeAction(this._getStore(), action, params);
  }

  async wait({ kind, sessionId, replyToMsgId = null, timeoutSec = 60, repoRoot = null }) {
    const daemon = await this._getHealthyDaemon();
    const boundedSec = Math.max(1, Math.min(300, Number(timeoutSec) || 60));

    if (daemon) {
      try {
        const res = await httpPostJson(
          daemon.host || '127.0.0.1',
          daemon.port,
          '/wait',
          { kind, sessionId, replyToMsgId, timeoutSec: boundedSec, repoRoot },
          daemon.token,
          (boundedSec + 5) * 1000,
        );
        if (res.ok) return res.result;
        throw new Error(res.error || 'Wait failed');
      } catch (err) {
        if (!['ECONNREFUSED', 'EPERM', 'EACCES'].includes(err.code)) {
          throw err;
        }
      }
    }

    if (!this.allowDirectFallback) {
      throw new Error('Bridge daemon unreachable for wait().');
    }

    // Direct SQLite polling fallback (200ms) for sandboxed environments
    const store = this._getStore();
    const deadline = Date.now() + boundedSec * 1000;
    while (Date.now() < deadline) {
      if (kind === 'reply') {
        const reply = store.findReply(replyToMsgId, sessionId);
        if (reply) {
          store.markMessageDelivered(reply.id, repoRoot);
          return { found: true, timed_out: false, reply };
        }
      } else {
        const messages = store.consumePendingMessages(sessionId, { repoRoot });
        if (messages.length > 0) {
          return { found: true, timed_out: false, messages };
        }
      }
      await sleep(200);
    }
    return { found: false, timed_out: true, reply: null, messages: [] };
  }

  /**
   * Subscribe to the broker SSE event stream for live push notifications (`claude/channel`).
   * Returns an unsubscribe function.
   */
  subscribeEvents({ repoKey, sessionId, onEvent, onError }) {
    let closed = false;
    let activeReq = null;

    const connect = async () => {
      if (closed) return;
      const daemon = await this._getHealthyDaemon();
      if (!daemon || closed) return;

      const qs = new URLSearchParams();
      if (repoKey) qs.set('repo_key', repoKey);
      if (sessionId) qs.set('session_id', sessionId);

      const req = http.request({
        hostname: daemon.host || '127.0.0.1',
        port: daemon.port,
        path: `/events?${qs.toString()}`,
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      }, (res) => {
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          const parts = buffer.split('\n\n');
          buffer = parts.pop() || '';
          for (const part of parts) {
            const line = part.split('\n').find((l) => l.startsWith('data:'));
            if (!line) continue;
            try {
              const payload = JSON.parse(line.slice(5).trim());
              onEvent?.(payload);
            } catch {
              // ignore malformed chunk
            }
          }
        });
        res.on('end', () => {
          if (!closed) setTimeout(connect, 1000).unref?.();
        });
      });

      req.on('error', (err) => {
        onError?.(err);
        if (!closed) setTimeout(connect, 2000).unref?.();
      });
      activeReq = req;
      req.end();
    };

    connect();
    return () => {
      closed = true;
      try { activeReq?.destroy(); } catch { /* ignore */ }
    };
  }
}

function pingHealth(host, port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: host,
      port,
      path: '/health',
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

function httpPostJson(host, port, urlPath, body, token, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: host,
      port,
      path: urlPath,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        'x-bridge-token': token,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? JSON.parse(text) : {});
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      const err = new Error('Broker RPC timed out');
      err.code = 'ETIMEDOUT';
      reject(err);
    });
    req.write(payload);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
