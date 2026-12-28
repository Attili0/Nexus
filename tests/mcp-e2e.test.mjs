import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/daemon.mjs';
import { resolveRepoInfo } from '../src/paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_BIN = path.resolve(__dirname, '..', 'bin', 'bridge.mjs');

class StdioMcpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      } else if (msg.method) {
        this.notifications.push(msg);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout for ${method}`));
      }, 8000);
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  close() {
    this.rl.close();
    this.proc.stdin.end();
    this.proc.kill();
  }
}

test('two real MCP stdio subprocesses exchange sync bridge_ask/reply, claude/channel push, and bridge watch wakeup', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mcp-home-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mcp-repo-'));
  fs.mkdirSync(path.join(repoDir, '.git', 'info'), { recursive: true });

  const env = { ...process.env, AGY_CLAUDE_BRIDGE_HOME: tmpHome };
  const prevHome = process.env.AGY_CLAUDE_BRIDGE_HOME;
  process.env.AGY_CLAUDE_BRIDGE_HOME = tmpHome;
  const daemon = await startDaemon({
    port: 0,
    dbPath: path.join(tmpHome, 'bridge.db'),
    writeInfo: true,
  });

  const agyProc = spawn(process.execPath, [BRIDGE_BIN, 'mcp', '--engine', 'antigravity', '--session', 'agy-test01', '--repo', repoDir], { env });
  const ccProc = spawn(process.execPath, [BRIDGE_BIN, 'mcp', '--engine', 'claude', '--session', 'cc-test01', '--repo', repoDir], { env });
  const agy = new StdioMcpClient(agyProc);
  const cc = new StdioMcpClient(ccProc);

  try {
    // 1. MCP Handshake & capability negotiation
    const initAgy = await agy.send('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'agy' } });
    const initCc = await cc.send('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'claude' } });
    assert.equal(initAgy.result.serverInfo.name, 'agy-claude-bridge');
    assert.ok(initCc.result.capabilities.experimental['claude/channel']);

    agy.notify('notifications/initialized');
    cc.notify('notifications/initialized');

    // 2. Verify lean 9-tool surface (including bridge_resource and bridge_user)
    const toolsRes = await agy.send('tools/list');
    assert.equal(toolsRes.result.tools.length, 9);
    const schemaBytes = Buffer.byteLength(JSON.stringify(toolsRes.result.tools), 'utf8');
    assert.ok(schemaBytes < 9500, `Expected lean tool schemas, got ${schemaBytes}B`);

    // 3. Register both sessions and pair 1:1
    await cc.send('tools/call', { name: 'bridge_status', arguments: { role: 'executor', alias: 'cc-exec' } });
    const statusAgy = await agy.send('tools/call', {
      name: 'bridge_status',
      arguments: { role: 'architect', alias: 'agy-arch', pair_with: 'cc-test01' },
    });
    assert.ok(statusAgy.result.content[0].text.includes('PAIRED: cc-test01'));

    // 4. Synchronous bridge_ask (agy) -> reply_to (cc) + verify claude/channel live push
    const t0 = Date.now();
    const askPromise = agy.send('tools/call', {
      name: 'bridge_ask',
      arguments: {
        summary: 'Confirm DB column type for refresh_tokens.hash',
        refs: ['migrations/001.sql:14'],
        timeout_sec: 10,
      },
    });

    // Wait briefly for cc to receive the message via claude/channel push or inbox
    let pushedMsgId = null;
    for (let i = 0; i < 40; i++) {
      const ch = cc.notifications.find((n) => n.method === 'notifications/claude/channel');
      if (ch) {
        pushedMsgId = ch.params.meta.msg_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pushedMsgId, 'Expected Claude Code MCP process to receive notifications/claude/channel push');

    await cc.send('tools/call', {
      name: 'bridge_send',
      arguments: {
        to: 'agy-test01',
        type: 'ANSWER',
        reply_to: pushedMsgId,
        summary: 'CHAR(64) SHA-256 hex with UNIQUE index',
      },
    });

    const askRes = await askPromise;
    const elapsed = Date.now() - t0;
    assert.ok(askRes.result.content[0].text.includes('CHAR(64) SHA-256 hex'));
    assert.ok(elapsed < 2000, `Expected fast E2E bridge_ask, took ${elapsed}ms`);

    // 5. Verify sandbox-safe `bridge watch` wakes up immediately on new incoming message
    const watchProc = spawn(process.execPath, [BRIDGE_BIN, 'watch', '--session', 'agy-test01', '--repo', repoDir, '--timeout', '5'], { env });
    let watchOut = '';
    watchProc.stdout.on('data', (d) => { watchOut += d.toString('utf8'); });

    const watchDone = new Promise((resolve) => watchProc.on('close', resolve));
    setTimeout(async () => {
      await cc.send('tools/call', {
        name: 'bridge_send',
        arguments: {
          to: 'agy-test01',
          type: 'REVIEW_REQ',
          priority: 'high',
          summary: 'Ready for adversarial review',
          refs: ['src/auth.mjs:1-50'],
        },
      });
    }, 150);

    const watchCode = await watchDone;
    assert.equal(watchCode, 0);
    assert.ok(watchOut.includes('Ready for adversarial review'));
    assert.ok(watchOut.includes('REFS: src/auth.mjs:1-50'));
  } finally {
    agy.close();
    cc.close();
    await daemon.close();
    if (prevHome === undefined) delete process.env.AGY_CLAUDE_BRIDGE_HOME;
    else process.env.AGY_CLAUDE_BRIDGE_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('chamada MCP sem repo_path não tira a sessão do projeto quando o servidor roda na pasta do plugin', async () => {
  // Antigravity global: o processo MCP começa na pasta do plugin, não na do projeto.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mcp-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mcp-proj-'));
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mcp-plugin-'));
  fs.mkdirSync(path.join(project, '.git', 'info'), { recursive: true });
  const prevHome = process.env.AGY_CLAUDE_BRIDGE_HOME;
  process.env.AGY_CLAUDE_BRIDGE_HOME = tmpHome;
  const daemon = await startDaemon({ port: 0, dbPath: path.join(tmpHome, 'bridge.db'), writeInfo: true });
  // Como o hook faz, com a pasta certa.
  const registered = daemon.store.registerSession({ sessionId: 'agy-proj01', engine: 'antigravity', repoPath: resolveRepoInfo(project).repoRoot });
  const proc = spawn(process.execPath, [BRIDGE_BIN, 'mcp', '--engine', 'antigravity'], { cwd: pluginDir, env: { ...process.env } });
  const client = new StdioMcpClient(proc);
  try {
    await client.send('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const res = await client.send('tools/call', { name: 'bridge_status', arguments: { session_id: 'agy-proj01' } });
    assert.ok(!res.result.isError, JSON.stringify(res.result));
    assert.equal(daemon.store.getSession('agy-proj01').repo_key, registered.repo_key);
  } finally {
    client.close();
    await daemon.close();
    if (prevHome === undefined) delete process.env.AGY_CLAUDE_BRIDGE_HOME;
    else process.env.AGY_CLAUDE_BRIDGE_HOME = prevHome;
  }
});
