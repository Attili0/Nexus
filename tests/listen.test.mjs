import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateHook, runHook } from '../src/hooks.mjs';
import { installRepo } from '../src/installer.mjs';
import { waitForWake } from '../src/listen.mjs';
import { getWakeFilePath, resolveRepoInfo } from '../src/paths.mjs';
import { presenceOf, readState, writeState } from '../src/presence.mjs';
import { BridgeStore } from '../src/store.mjs';

const BRIDGE_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'bridge.mjs');

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-listen-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const root = resolveRepoInfo(repo).repoRoot;
  const dbPath = path.join(dir, 'bridge.db');
  const store = new BridgeStore(dbPath);
  store.registerSession({ sessionId: 'agy-peer0001', engine: 'antigravity', repoPath: repo });
  const id = 'cc-aaaaaaaa';
  store.registerSession({ sessionId: id, engine: 'claude', repoPath: repo });
  const send = (type, summary = 'aviso', to = id) => store.sendMessage({ repoPath: repo, fromSessionId: 'agy-peer0001', to, type, summary });
  const readWake = () => JSON.parse(fs.readFileSync(getWakeFilePath(root, id), 'utf8'));
  return { dir, repo, root, dbPath, store, id, send, readWake };
}

test('configurações de coordenação têm padrões e validam', () => {
  const { store } = makeEnv();
  const s = store.getUserSettings();
  assert.equal(s.autonomy, 'por_tamanho');
  assert.equal(s.script_author, 'perguntar');
  assert.deepEqual(s.listen, { claude: true, codex: true, antigravity: true });
  assert.equal(s.wake_limit, 10);
  store.setUserSettings({ listen: { codex: false } });
  assert.deepEqual(store.getUserSettings().listen, { claude: true, codex: false, antigravity: true });
  for (const bad of [{ autonomy: 'x' }, { script_author: 'x' }, { wake_limit: 0 }, { wake_limit: 101 }, { wake_limit: 2.5 }, { listen: { outro: true } }, { listen: null }]) {
    assert.throws(() => store.setUserSettings(bad), /INVALID_SETTINGS/, JSON.stringify(bad));
  }
});

test('presença: ativa, escutando e fora, com validade', () => {
  const { root, id } = makeEnv();
  assert.equal(presenceOf(root, id), 'fora');
  writeState(root, id, { state: 'active' });
  assert.equal(presenceOf(root, id), 'ativa');
  assert.equal(presenceOf(root, id, Date.now() + 600001), 'fora');
  writeState(root, id, { state: 'listening', token: 't1' });
  assert.equal(presenceOf(root, id), 'escutando');
  assert.equal(presenceOf(root, id, Date.now() + 45001), 'fora');
  writeState(root, id, { state: 'idle' });
  assert.equal(presenceOf(root, id), 'fora');
});

test('estado corrompido é tratado como ausente e gravar mescla', () => {
  const { root, id } = makeEnv();
  writeState(root, id, { state: 'active', wakes: 3 });
  writeState(root, id, { state: 'idle' });
  assert.equal(readState(root, id).wakes, 3);
  fs.writeFileSync(path.join(root, '.agent-bridge', 'signals', `${id}.state.json`), '{quebrado');
  assert.equal(readState(root, id), null);
  assert.equal(presenceOf(root, id), 'fora');
});

test('sinal de despertar conta só mensagens que pedem ação', () => {
  const { send, readWake } = makeEnv();
  send('STATUS');
  assert.equal(readWake().wakeable, 0);
  send('QUESTION');
  assert.equal(readWake().wakeable, 1);
  assert.equal(readWake().count, 2);
});

// --- Escuta e freio -------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('tempo esgotado esperando a condição');
    await sleep(10);
  }
}
function listenEnv() {
  const env = makeEnv();
  const opts = { sessionId: env.id, engine: 'claude', repoRoot: env.root, dbPath: env.dbPath, pollMs: 20, heartbeatMs: 50, maxMs: 5000 };
  const hook = (event, payload = {}) => evaluateHook({ engine: 'claude', event, dbPath: env.dbPath, payload: { session_id: 'aaaaaaaa', cwd: env.repo, ...payload } });
  const listening = () => until(() => presenceOf(env.root, env.id) === 'escutando');
  return { ...env, opts, hook, listening };
}

test('mensagem que pede ação acorda; aviso de situação não', async () => {
  const { opts, send, listening, root, id } = listenEnv();
  const w = waitForWake(opts);
  await listening();
  send('STATUS', 'aviso');
  await sleep(150);
  assert.equal(presenceOf(root, id), 'escutando');
  send('QUESTION', 'oi?');
  const r = await w;
  assert.equal(r.reason, 'message');
  assert.match(r.text, /oi\?/);
  assert.match(r.text, /aviso/);
  assert.equal(presenceOf(root, id), 'ativa');
  assert.equal(readState(root, id).wakes, 1);
});

test('pedido em action acorda mesmo em STATUS; ACK não', () => {
  // STATUS é o tipo padrão: uma IA pede algo nele e o pedido ficava parado na caixa.
  const { store, repo, id } = makeEnv();
  const send = (type, action) => store.sendMessage({ repoPath: repo, fromSessionId: 'agy-peer0001', to: id, type, summary: 's', action });
  send('STATUS', '   ');
  send('ACK', 'ignorar');
  assert.equal(store.countWakeableMessages(id), 0);
  send('STATUS', 'Inclua sua solução no arquivo');
  assert.equal(store.countWakeableMessages(id), 1);
});

test('freio: ao atingir o limite não consome, avisa uma vez e volta quando o usuário escreve', async () => {
  const { opts, send, store, hook, root, id } = listenEnv();
  store.setUserSettings({ wake_limit: 2 });
  writeState(root, id, { state: 'active', wakes: 2 });
  send('QUESTION', 'mais uma');
  assert.equal((await waitForWake(opts)).reason, 'braked');
  assert.equal((await waitForWake(opts)).reason, 'braked');
  assert.deepEqual(hook('Stop'), {});
  assert.equal(store.countPendingMessages(id), 1);
  assert.equal(presenceOf(root, id), 'fora');
  assert.equal(store.listNotifications({}).filter((n) => /parou de acordar/.test(n.summary)).length, 1);
  assert.match(JSON.stringify(hook('UserPromptSubmit', { prompt: 'continue' })), /mais uma/);
  assert.equal(readState(root, id).wakes, 0);
  assert.equal(readState(root, id).braked, false);
});

test('despertar com cara de fala do usuário não zera o freio', () => {
  const { hook, root, id } = listenEnv();
  for (const prompt of ['<BRIDGE_INBOX to="x" count="1">…', '<system-reminder>\nStop hook…', '<task-notification>\n<task-id>…']) {
    writeState(root, id, { state: 'active', wakes: 3 });
    hook('UserPromptSubmit', { prompt });
    assert.equal(readState(root, id).wakes, 3, prompt);
  }
});

test('janela fechada: a escuta órfã não consome a mensagem', async () => {
  const { opts, send, store, id, root } = listenEnv();
  const w = waitForWake({ ...opts, parentAlive: () => false });
  send('QUESTION', 'oi?');
  assert.equal((await w).reason, 'orphan');
  assert.equal(store.countPendingMessages(id), 1);
  assert.equal(presenceOf(root, id), 'fora');
});

test('usuário escreve e mensagem chega juntos: entrega única', async () => {
  const { opts, send, hook, listening } = listenEnv();
  const w = waitForWake(opts);
  await listening();
  send('QUESTION', 'única');
  const out = JSON.stringify(hook('UserPromptSubmit', { prompt: 'oi' }));
  const r = await w;
  assert.equal([out, r.text].filter((t) => t.includes('única')).length, 1);
});

test('segunda escuta substitui a primeira; desligar encerra', async () => {
  const { opts, store, listening, root, id } = listenEnv();
  const first = waitForWake(opts);
  await listening();
  const token = readState(root, id).token;
  const second = waitForWake(opts);
  assert.equal((await first).reason, 'superseded');
  assert.notEqual(readState(root, id).token, token);
  assert.equal(presenceOf(root, id), 'escutando');
  store.setUserSettings({ listen: { claude: false } });
  assert.equal((await second).reason, 'disabled');
  assert.equal(presenceOf(root, id), 'fora');
  assert.equal((await waitForWake(opts)).reason, 'disabled');
});

test('fim de sessão encerra a escuta, e abrir a sessão não a derruba', async () => {
  const { opts, hook, listening } = listenEnv();
  const w = waitForWake(opts);
  await listening();
  hook('SessionStart', { source: 'startup' });
  await sleep(100);
  await listening();
  hook('SessionEnd', { reason: 'other' });
  assert.equal((await w).reason, 'superseded');
});

test('escuta renova a sessão para ela não sumir da lista do time', async () => {
  const { opts, store, listening, id, root } = listenEnv();
  store.db.prepare('UPDATE sessions SET last_seen_at = 1 WHERE id = ?').run(id);
  const w = waitForWake(opts);
  await listening();
  await until(() => store.getSession(id).last_seen_at > 1);
  writeState(root, id, { state: 'idle' });
  await w;
});

function runCli(engine, event, payload, env, extraEnv = {}) {
  return spawnSync(process.execPath, [BRIDGE_BIN, 'hook', '--engine', engine, '--event', event], {
    env: { ...process.env, AGY_CLAUDE_BRIDGE_HOME: env.dir, ...extraEnv },
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 8000,
  });
}

test('CLI: Listen do Claude sai com código 2 e texto em stderr; Stop do Codex e do Antigravity continuam a vez', () => {
  const env = makeEnv();
  env.send('QUESTION', 'pergunta ao claude');
  const claude = runCli('claude', 'Listen', { session_id: 'aaaaaaaa', cwd: env.repo }, env);
  assert.equal(claude.status, 2);
  assert.match(claude.stderr, /pergunta ao claude/);
  assert.equal(claude.stdout, '');

  env.store.registerSession({ sessionId: 'cdx-bbbbbbbb', engine: 'codex', repoPath: env.repo });
  env.send('QUESTION', 'pergunta ao codex', 'cdx-bbbbbbbb');
  const codex = runCli('codex', 'Stop', { session_id: 'bbbbbbbb', cwd: env.repo, stop_hook_active: true }, env);
  assert.equal(codex.status, 0);
  assert.equal(JSON.parse(codex.stdout).decision, 'block');

  env.store.registerSession({ sessionId: 'agy-cccccccc', engine: 'antigravity', repoPath: env.repo });
  env.store.sendMessage({ repoPath: env.repo, fromSessionId: env.id, to: 'agy-cccccccc', type: 'QUESTION', summary: 'pergunta ao gemini' });
  const agy = runCli('antigravity', 'Stop', { conversationId: 'cccccccc', workspacePaths: [env.repo], fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, env);
  assert.equal(JSON.parse(agy.stdout).decision, 'continue');
  assert.match(JSON.parse(agy.stdout).reason, /pergunta ao gemini/);
});

test('CLI: o Stop do Codex segura a vez e continua quando a mensagem chega depois', async () => {
  const env = makeEnv();
  const cdx = 'cdx-bbbbbbbb';
  env.store.registerSession({ sessionId: cdx, engine: 'codex', repoPath: env.repo });
  const child = spawn(process.execPath, [BRIDGE_BIN, 'hook', '--engine', 'codex', '--event', 'Stop'], { env: { ...process.env, AGY_CLAUDE_BRIDGE_HOME: env.dir } });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stdin.end(JSON.stringify({ session_id: 'bbbbbbbb', cwd: env.repo }));
  await until(() => presenceOf(env.root, cdx) === 'escutando', 8000);
  assert.equal(out, '');
  env.send('TASK_DELEGATE', 'tarefa nova', cdx);
  await new Promise((r) => child.on('close', r));
  assert.equal(JSON.parse(out).decision, 'block');
  assert.match(JSON.parse(out).reason, /tarefa nova/);
});

test('Antigravity não espera quando a vez não acabou de verdade nem em subagente ou execução sem escuta', () => {
  const env = makeEnv();
  const base = { conversationId: 'cccccccc', workspacePaths: [env.repo], fullyIdle: true, terminationReason: 'NO_TOOL_CALL' };
  const cases = [
    [{ ...base, terminationReason: 'USER_CANCELED' }],
    [{ ...base, terminationReason: 'ERROR' }],
    [{ ...base, fullyIdle: false }],
    [{ ...base, rootConversationId: 'dddddddd' }],
    [base, { AGY_CLAUDE_BRIDGE_NO_LISTEN: '1' }],
  ];
  for (const [payload, extra] of cases) {
    const r = runCli('antigravity', 'Stop', payload, env, extra);
    assert.equal(r.status, 0, JSON.stringify(payload));
    assert.deepEqual(JSON.parse(r.stdout), {});
  }
});

test('Antigravity devolve a vez quando o usuário escreve durante a espera', async () => {
  const env = makeEnv();
  const artifactDirectoryPath = path.join(env.dir, 'brain');
  const queue = path.join(artifactDirectoryPath, '.system_generated', 'messages', 'undelivered');
  fs.mkdirSync(queue, { recursive: true });
  const agy = 'agy-cccccccc';
  const p = runHook({ engine: 'antigravity', event: 'Stop', dbPath: env.dbPath, payload: { conversationId: 'cccccccc', workspacePaths: [env.repo], fullyIdle: true, artifactDirectoryPath } });
  await until(() => presenceOf(env.root, agy) === 'escutando');
  fs.writeFileSync(path.join(queue, 'msg-do-usuario'), '');
  assert.equal((await p).stdout, '{}\n');
  assert.equal(presenceOf(env.root, agy), 'fora');
  // A fala seguinte do usuário zera o freio; a continuação do próprio despertar, não.
  const pre = (invocationNum) => evaluateHook({ engine: 'antigravity', event: 'PreInvocation', dbPath: env.dbPath, payload: { conversationId: 'cccccccc', workspacePaths: [env.repo], invocationNum } });
  writeState(env.root, agy, { state: 'idle', wakes: 4 });
  pre(0);
  assert.equal(readState(env.root, agy).wakes, 0);
  writeState(env.root, agy, { state: 'active', wakes: 4 });
  pre(1);
  assert.equal(readState(env.root, agy).wakes, 4);
});

test('instalador liga a escuta nas três ferramentas', () => {
  const { repo } = makeEnv();
  installRepo(repo);
  installRepo(repo);
  const read = (...p) => JSON.parse(fs.readFileSync(path.join(repo, ...p), 'utf8'));
  const claude = read('.claude', 'settings.json').hooks;
  for (const ev of ['Stop', 'SessionStart']) {
    const listen = claude[ev].flatMap((g) => g.hooks).filter((h) => h.command.includes('--event Listen'));
    assert.equal(listen.length, 1, ev);
    assert.equal(listen[0].asyncRewake, true);
    assert.equal(listen[0].timeout, 86400);
  }
  assert.ok(claude.SessionEnd);
  assert.equal(claude.Interrupt, undefined);
  const codex = read('.codex', 'hooks.json').hooks;
  assert.equal(codex.Stop[0].hooks[0].timeout, 86400);
  assert.ok(codex.SessionEnd[0].hooks[0].timeout <= 3);
  assert.equal(read('.agents', 'plugins', 'agy-claude-bridge', 'hooks.json')['agy-claude-bridge'].Stop[0].timeout, 86400);
});

// --- Correções da revisão final -------------------------------------------

test('leitor sumiu com o processo pai ainda vivo: a mensagem continua pendente', { skip: process.platform !== 'win32' }, async () => {
  const { dir, repo, root, id, send, store } = listenEnv();
  const child = spawn(process.execPath, [BRIDGE_BIN, 'hook', '--engine', 'claude', '--event', 'Listen'], { env: { ...process.env, AGY_CLAUDE_BRIDGE_HOME: dir } });
  const closed = new Promise((r) => child.on('exit', r));
  child.stdin.end(JSON.stringify({ session_id: 'aaaaaaaa', cwd: repo }));
  await until(() => presenceOf(root, id) === 'escutando', 8000);
  child.stdout.destroy(); // como a ferramenta morta; este processo, o pai, segue vivo
  await sleep(200);
  send('QUESTION', 'alguém aí?');
  assert.equal(await closed, 0);
  assert.equal(store.countPendingMessages(id), 1);
  assert.equal(presenceOf(root, id), 'fora');
});

test('resposta acorda quem perguntou, seja qual for o tipo; confirmação de leitura não', () => {
  const { store, repo, id, readWake } = makeEnv();
  const asked = store.sendMessage({ repoPath: repo, fromSessionId: id, to: 'agy-peer0001', type: 'QUESTION', summary: 'pode revisar?' });
  const reply = (type, replyTo) => store.sendMessage({ repoPath: repo, fromSessionId: 'agy-peer0001', to: id, type, summary: 'r', replyTo });
  reply('ACK', asked.msg_id);
  assert.equal(readWake().wakeable, 0);
  reply('STATUS', 'm_inexistente');
  assert.equal(readWake().wakeable, 0);
  reply('STATUS', asked.msg_id);
  assert.equal(readWake().wakeable, 1);
});

test('banco ocupado não encerra a escuta', async () => {
  const { opts, send, root, id } = listenEnv();
  let failures = 3;
  const openStore = (p) => {
    if (failures-- > 0) throw new Error('database is locked');
    return new BridgeStore(p);
  };
  const w = waitForWake({ ...opts, openStore });
  await until(() => presenceOf(root, id) === 'escutando');
  failures = 2;
  send('QUESTION', 'oi?');
  const r = await w;
  assert.equal(r.reason, 'message');
  assert.match(r.text, /oi\?/);
  assert.ok(failures < 0, 'as falhas simuladas aconteceram');
});

test('subagente do Claude não derruba a escuta nem fica com a mensagem', async () => {
  const { opts, send, hook, listening, root, id } = listenEnv();
  const w = waitForWake(opts);
  await listening();
  assert.deepEqual(hook('PostToolUse', { tool_name: 'Read', agent_id: 'agent-abc123' }), {});
  assert.equal(presenceOf(root, id), 'escutando');
  send('QUESTION', 'para a principal');
  assert.deepEqual(hook('PostToolUse', { tool_name: 'Read', agent_id: 'agent-abc123' }), {});
  assert.match((await w).text, /para a principal/);
});
