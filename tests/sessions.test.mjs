import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../src/store.mjs';
import { evaluateHook } from '../src/hooks.mjs';
import { installGlobal, installRepo, runDoctor } from '../src/installer.mjs';
import { getSignalsDir, getWakeFilePath, resolveRepoInfo } from '../src/paths.mjs';

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `bridge-${name}-`));
const clean = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const prompt = (dbPath, cwd) => evaluateHook({
  engine: 'claude',
  event: 'UserPromptSubmit',
  dbPath,
  payload: { session_id: 'abcd1234-0000', cwd, hook_event_name: 'UserPromptSubmit' },
});

test('entrar numa subpasta sem Git não muda o projeto da sessão', () => {
  const home = tmp('home');
  const project = tmp('proj');
  const sub = path.join(project, 'saida');
  fs.mkdirSync(sub);
  const dbPath = path.join(home, 'bridge.db');
  try {
    prompt(dbPath, project);
    const store = new BridgeStore(dbPath);
    const root = resolveRepoInfo(project).repoRoot;
    store.sendMessage({ from: 'cli-user', to: 'cc-abcd1234', repoPath: project, type: 'STATUS', summary: 'aviso-do-time' });
    assert.ok(fs.existsSync(getWakeFilePath(root, 'cc-abcd1234')));

    const out = prompt(dbPath, sub);
    assert.match(JSON.stringify(out), /aviso-do-time/);
    assert.equal(store.getSession('cc-abcd1234').repo_root, root);
    assert.equal(fs.existsSync(getSignalsDir(resolveRepoInfo(sub).repoRoot)), false);

    // chamada MCP com repo_path de subpasta
    store.registerSession({ sessionId: 'cc-abcd1234', engine: 'claude', repoPath: sub });
    assert.equal(store.getSession('cc-abcd1234').repo_root, root);
    store.close();
  } finally {
    clean(home, project);
  }
});

test('repositório Git dentro da pasta continua sendo outro projeto', () => {
  const home = tmp('home');
  const project = tmp('proj');
  const nested = path.join(project, 'outro');
  fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
  try {
    const store = new BridgeStore(path.join(home, 'bridge.db'));
    store.registerSession({ sessionId: 'cc-x', engine: 'claude', repoPath: project });
    store.registerSession({ sessionId: 'cc-x', engine: 'claude', repoPath: nested });
    assert.equal(store.getSession('cc-x').repo_root, resolveRepoInfo(nested).repoRoot);
    store.close();
  } finally {
    clean(home, project);
  }
});

test('doctor --repo vale a instalação global em projeto sem instalação própria', () => {
  const home = tmp('home');
  const project = tmp('proj');
  try {
    // um settings.json do próprio usuário não conta como instalação do Nexus
    fs.mkdirSync(path.join(project, '.claude'));
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), '{"hooks":{"PreToolUse":[],"PostToolUse":[],"Stop":[]}}');
    assert.equal(runDoctor({ repoPath: project, homeDir: home }).ok, false);

    installGlobal({ homeDir: home });
    const doc = runDoctor({ repoPath: project, homeDir: home });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks));
    assert.ok(doc.checks.some((c) => c.label === 'scope' && /global/.test(c.detail)));
  } finally {
    clean(home, project);
  }
});

test('doctor --repo continua acusando instalação de projeto incompleta, mesmo com a global', () => {
  const home = tmp('home');
  const project = tmp('proj');
  try {
    installRepo(project, { homeDir: home });
    installGlobal({ homeDir: home });
    fs.rmSync(path.join(project, '.mcp.json'));
    assert.equal(runDoctor({ repoPath: project, homeDir: home }).ok, false);
  } finally {
    clean(home, project);
  }
});

test('aviso inicial diz o que fazer quando as ferramentas bridge_* não existem', () => {
  const home = tmp('home');
  const project = tmp('proj');
  try {
    const out = JSON.stringify(prompt(path.join(home, 'bridge.db'), project));
    assert.match(out, /ferramentas adiadas/);
    assert.match(out, /reabrir a conversa/);
  } finally {
    clean(home, project);
  }
});

test('passar pela pasta acima do repositório não tira a sessão do time', () => {
  const home = tmp('home');
  const parent = tmp('pai');
  const project = path.join(parent, 'repo');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const dbPath = path.join(home, 'bridge.db');
  try {
    prompt(dbPath, project);
    prompt(dbPath, parent);
    const store = new BridgeStore(dbPath);
    assert.equal(store.getSession('cc-abcd1234').repo_root, resolveRepoInfo(project).repoRoot);
    store.close();
  } finally {
    clean(home, parent);
  }
});

test('voltar a um repositório já visitado devolve a sessão ao time dele', () => {
  const home = tmp('home');
  const first = tmp('um');
  const second = tmp('dois');
  for (const dir of [first, second]) fs.mkdirSync(path.join(dir, '.git'));
  const dbPath = path.join(home, 'bridge.db');
  try {
    prompt(dbPath, first);
    prompt(dbPath, second);
    prompt(dbPath, first);
    const store = new BridgeStore(dbPath);
    assert.equal(store.getSession('cc-abcd1234').repo_root, resolveRepoInfo(first).repoRoot);
    store.close();
  } finally {
    clean(home, first, second);
  }
});
