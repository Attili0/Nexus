import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateHook, extractApplyPatchPaths } from '../src/hooks.mjs';
import { resolveRepoInfo } from '../src/paths.mjs';
import { deriveSessionId } from '../src/protocol.mjs';
import { BridgeStore } from '../src/store.mjs';
import { executeBridgeAction } from '../src/daemon.mjs';
import { createMcpHandler } from '../src/mcp-server.mjs';
import { renderDashboardHtml } from '../src/dashboard.mjs';
import { installGlobal, installRepo, runDoctor, uninstallGlobal, uninstallRepo } from '../src/installer.mjs';

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const store = new BridgeStore(path.join(dir, 'bridge.db'));
  const agent = store.registerSession({ sessionId: 'cc-agent001', engine: 'claude', repoPath: repo });
  return { dir, repo, store, agent };
}

test('deriveSessionId usa o prefixo cdx- para o Codex', () => {
  assert.equal(deriveSessionId('codex', 'thr_abc12345'), 'cdx-thrabc12');
  assert.match(deriveSessionId('codex', null), /^cdx-[0-9a-f]{8}$/);
});

test('extractApplyPatchPaths lê todos os arquivos do patch', () => {
  const patch = '*** Begin Patch\n*** Update File: src/a.mjs\n@@\n-x\n+y\n*** Add File: docs\\b.md\n+oi\n*** Update File: src/c.mjs\n*** Move to: src/d.mjs\n*** Delete File: old/e.txt\n*** Update File: src/a.mjs\n*** End Patch';
  assert.deepEqual(extractApplyPatchPaths(patch), ['src/a.mjs', 'docs\\b.md', 'src/c.mjs', 'src/d.mjs', 'old/e.txt']);
  assert.deepEqual(extractApplyPatchPaths('*** Begin Patch\r\n*** Add File: pasta com espaço/x.md\r\n*** End Patch'), ['pasta com espaço/x.md']);
  assert.deepEqual(extractApplyPatchPaths(undefined), []);
});

test('Codex: SessionStart injeta banner cdx-, PreToolUse nega patch com arquivo bloqueado, Stop evita laço', () => {
  const { dir, repo, store } = makeEnv();
  const dbPath = path.join(dir, 'bridge.db');
  const start = evaluateHook({ engine: 'codex', event: 'SessionStart', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, hook_event_name: 'SessionStart', source: 'startup' } });
  assert.match(start.hookSpecificOutput.additionalContext, /session_id="cdx-thrabc12"/);
  assert.equal(store.getSession('cdx-thrabc12').engine, 'codex');
  const r = resolveRepoInfo(repo);
  store.acquireLocks({ repoKey: r.repoKey, repoRoot: r.repoRoot, sessionId: 'cc-agent001', paths: ['src/'], reason: 'refactor' });
  const pre = evaluateHook({ engine: 'codex', event: 'PreToolUse', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** Update File: src/x.mjs\n*** End Patch' } } });
  assert.equal(pre.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(pre.hookSpecificOutput.permissionDecisionReason, /src\/x\.mjs/);
  const free = evaluateHook({ engine: 'codex', event: 'PreToolUse', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** End Patch' } } });
  assert.deepEqual(free, {});
  store.sendMessage({ repoPath: repo, fromSessionId: 'cc-agent001', to: 'cdx-thrabc12', type: 'QUESTION', summary: 'oi?' });
  const stop = evaluateHook({ engine: 'codex', event: 'Stop', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, stop_hook_active: true } });
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /oi\?/);
  assert.deepEqual(evaluateHook({ engine: 'codex', event: 'Stop', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, stop_hook_active: true } }), {}, 'consumo único: sem laço');
});

async function mcpCall(h, name, args) {
  const res = await h.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: res.result.content[0].text, isError: res.result.isError };
}

test('MCP codex recusa adivinhar entre duas sessões', async () => {
  const { store, repo } = makeEnv();
  const client = { call: async (a, p) => executeBridgeAction(store, a, p), wait: async () => ({}) };
  store.registerSession({ sessionId: 'cdx-aaaa1111', engine: 'codex', repoPath: repo });
  const single = createMcpHandler({ client, engine: 'codex', defaultRepoPath: repo });
  const one = await mcpCall(single, 'bridge_inbox', {});
  assert.equal(one.isError, false);
  store.registerSession({ sessionId: 'cdx-bbbb2222', engine: 'codex', repoPath: repo });
  const h = createMcpHandler({ client, engine: 'codex', defaultRepoPath: repo });
  const res = await mcpCall(h, 'bridge_inbox', {});
  assert.equal(res.isError, true);
  assert.match(res.text, /AMBIGUOUS_SESSION:.*cdx-aaaa1111.*cdx-bbbb2222/s);
  const ok = await mcpCall(h, 'bridge_inbox', { session_id: 'cdx-aaaa1111' });
  assert.equal(ok.isError, false);
  const after = await mcpCall(h, 'bridge_inbox', {});
  assert.equal(after.isError, false, 'depois de escolher, a sessão fica vinculada');
});

test('painel mostra selo próprio para sessões codex', () => {
  const html = renderDashboardHtml({});
  assert.ok(html.includes('.badge.codex'));
  assert.ok(html.includes("engineBadge("));
});

test('instalação Codex no repo é não destrutiva e reversível', () => {
  const { repo } = makeEnv();
  fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.codex', 'config.toml'), 'model = "gpt-5"\n');
  fs.writeFileSync(path.join(repo, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo meu' }] }] } }));
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Regras do projeto\n');
  installRepo(repo); installRepo(repo); // idempotente
  const toml = fs.readFileSync(path.join(repo, '.codex', 'config.toml'), 'utf8');
  assert.ok(toml.startsWith('model = "gpt-5"'));
  assert.equal(toml.match(/\[mcp_servers\.agy-claude-bridge\]/g).length, 1);
  assert.match(toml, /"mcp", "--engine", "codex"/);
  assert.doesNotMatch(toml, /[^\\]\\[^\\"]/, 'barras invertidas do caminho precisam estar escapadas no TOML');
  const hooks = JSON.parse(fs.readFileSync(path.join(repo, '.codex', 'hooks.json'), 'utf8')).hooks;
  assert.ok(hooks.Stop.some((g) => g.hooks.some((h) => h.command === 'echo meu')));
  assert.equal(hooks.Stop.filter((g) => g.hooks.some((h) => h.command.includes('hook --engine codex'))).length, 1);
  assert.equal(hooks.PreToolUse[0].matcher, '^apply_patch$|Edit|Write');
  assert.equal(hooks.PostToolUse[0].matcher, undefined, 'sem matcher = todas as ferramentas; "*" não é regex válida');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) assert.ok(hooks[ev], ev);
  assert.ok(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8').includes('bridge_user'));
  const codexChecks = runDoctor({ repoPath: repo }).checks.filter((c) => c.label.startsWith('codex_'));
  assert.equal(codexChecks.length, 4);
  assert.ok(codexChecks.every((c) => c.ok), JSON.stringify(codexChecks));
  uninstallRepo(repo);
  assert.equal(fs.readFileSync(path.join(repo, '.codex', 'config.toml'), 'utf8').trim(), 'model = "gpt-5"');
  assert.equal(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8').trim(), '# Regras do projeto');
  const after = JSON.parse(fs.readFileSync(path.join(repo, '.codex', 'hooks.json'), 'utf8')).hooks;
  assert.deepEqual(after, { Stop: [{ hooks: [{ type: 'command', command: 'echo meu' }] }] });
});

test('doctor acusa hooks desligados no Codex', () => {
  const { repo } = makeEnv();
  installRepo(repo);
  fs.appendFileSync(path.join(repo, '.codex', 'config.toml'), '\n[features]\nhooks = false\n');
  const check = runDoctor({ repoPath: repo }).checks.find((c) => c.label === 'codex_hooks_enabled');
  assert.equal(check.ok, false);
  assert.match(check.detail, /\/hooks/);
});

test('instalação global do Codex usa CODEX_HOME com backup e é reversível', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-home-'));
  const codexHome = path.join(home, 'codex-custom');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "o4"\n');
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const res = installGlobal({ homeDir: home });
    assert.ok(res.targets.includes(path.join(codexHome, 'config.toml')));
    assert.ok(fs.existsSync(path.join(codexHome, 'config.toml.bak')));
    assert.match(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), /\[mcp_servers\.agy-claude-bridge\]/);
    assert.ok(fs.existsSync(path.join(codexHome, 'hooks.json')));
    assert.ok(runDoctor({ homeDir: home, checkGlobal: true }).checks.filter((c) => c.label.startsWith('codex_')).every((c) => c.ok));
    uninstallGlobal({ homeDir: home });
    assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').trim(), 'model = "o4"');
    assert.ok(!fs.existsSync(path.join(home, '.codex')), 'não cria ~/.codex quando CODEX_HOME está definido');
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev;
  }
});
