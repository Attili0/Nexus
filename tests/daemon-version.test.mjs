import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DAEMON_API, outdatedDaemon, startDaemon, stopOutdatedDaemon } from '../src/daemon.mjs';
import { installRepo, runDoctor } from '../src/installer.mjs';
import { createMcpHandler } from '../src/mcp-server.mjs';

process.env.AGY_CLAUDE_BRIDGE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-version-'));
const infoPath = path.join(process.env.AGY_CLAUDE_BRIDGE_HOME, 'daemon.json');
const doctorCheck = () => runDoctor({ repoPath: process.env.AGY_CLAUDE_BRIDGE_HOME, homeDir: process.env.AGY_CLAUDE_BRIDGE_HOME }).checks.find((c) => c.label === 'daemon');

// Imita o daemon de uma versão anterior: responde /health sem dizer a versão.
function oldDaemon() {
  const code = `const s=require('http').createServer((q,r)=>r.end(JSON.stringify({ok:true,pid:process.pid})));
    s.listen(0,'127.0.0.1',()=>console.log(s.address().port))`;
  const child = spawn(process.execPath, ['-e', code]);
  return new Promise((resolve) => child.stdout.once('data', (d) => resolve({ child, port: Number(d) })));
}

test('daemon atual não é tratado como antigo', async () => {
  const d = await startDaemon({ port: 0, writeInfo: true });
  try {
    assert.equal(d.info.api, DAEMON_API);
    assert.equal(outdatedDaemon(), null);
    assert.equal(await stopOutdatedDaemon(), false);
    assert.equal(doctorCheck().ok, true);
  } finally {
    await d.close();
  }
});

test('daemon de versão anterior é apontado pelo doctor e encerrado', async () => {
  const { child, port } = await oldDaemon();
  const gone = new Promise((r) => child.once('exit', r));
  fs.writeFileSync(infoPath, JSON.stringify({ pid: child.pid, port, host: '127.0.0.1', token: 't' }));
  assert.equal(doctorCheck().ok, false);
  assert.equal(await stopOutdatedDaemon(), true);
  await gone;
  assert.equal(doctorCheck().ok, true);
});

test('processo que apenas herdou o número do daemon não é encerrado', async () => {
  const { child, port } = await oldDaemon();
  const other = http.createServer((q, r) => r.end(JSON.stringify({ ok: true, pid: 1 }))).listen(0, '127.0.0.1');
  await new Promise((r) => other.once('listening', r));
  fs.writeFileSync(infoPath, JSON.stringify({ pid: child.pid, port: other.address().port, host: '127.0.0.1', token: 't' }));
  assert.equal(await stopOutdatedDaemon(), false);
  assert.equal(child.exitCode, null);
  assert.ok(port);
  child.kill();
  other.close();
});

test('a versão vem do package.json no servidor MCP e no plugin do Antigravity', async () => {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const res = await createMcpHandler({ client: {} }).handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(res.result.serverInfo.version, version);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-version-repo-'));
  installRepo(repo, { homeDir: process.env.AGY_CLAUDE_BRIDGE_HOME });
  const plugin = path.join(repo, '.agents', 'plugins', 'agy-claude-bridge', 'plugin.json');
  assert.equal(JSON.parse(fs.readFileSync(plugin, 'utf8')).version, version);
});
