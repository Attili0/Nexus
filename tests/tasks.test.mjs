import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeBridgeAction } from '../src/daemon.mjs';
import { createMcpHandler } from '../src/mcp-server.mjs';
import { resolveRepoInfo } from '../src/paths.mjs';
import { BridgeStore } from '../src/store.mjs';

const CC = 'cc-aaaaaa';
const CDX = 'cdx-bbbbbb';
const AGY = 'agy-cccccc';

function makeEnv({ peers = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tasks-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const { repoKey, repoRoot } = resolveRepoInfo(repo);
  const store = new BridgeStore(path.join(dir, 'bridge.db'));
  store.registerSession({ sessionId: CC, engine: 'claude', repoPath: repo });
  if (peers) {
    store.registerSession({ sessionId: CDX, engine: 'codex', alias: 'revisor', repoPath: repo });
    store.registerSession({ sessionId: AGY, engine: 'antigravity', repoPath: repo });
  }
  const create = (extra = {}) => store.createTask({ repoKey, createdBy: CC, title: 'Revisar parser', repoPath: repo, ...extra });
  const claim = (taskId, sessionId) => store.claimTask({ taskId, sessionId });
  const submit = (taskId, sessionId) => store.submitTask({ taskId, sessionId, repoPath: repo });
  const cancel = (taskId, sessionId, notes) => store.cancelTask({ taskId, sessionId, notes, repoPath: repo });
  const pendingFor = (id) => store.consumePendingMessages(id).map((m) => `${m.type} ${m.summary}`).join('\n');
  const client = { call: async (a, p) => executeBridgeAction(store, a, p), wait: async () => ({}) };
  const handler = createMcpHandler({ client, engine: 'claude', defaultSessionId: CC, defaultRepoPath: repo });
  const mcp = async (name, args) => (await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text;
  const rawInsertTask = (id, status, assignedTo) => store.db.prepare(
    'INSERT INTO tasks (id, repo_key, title, status, created_by, assigned_to, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)',
  ).run(id, repoKey, 'antiga', status, CC, assignedTo);
  return { store, repo, repoKey, create, claim, submit, cancel, pendingFor, mcp, rawInsertTask };
}

test('assign_to vira id de sessão e reserva a tarefa', () => {
  const { store, create, claim } = makeEnv();
  const { task, notification } = create({ assignTo: 'revisor' });
  assert.equal(task.assigned_to, CDX);
  assert.equal(notification.to_session, CDX);
  assert.throws(() => claim(task.id, AGY), /TASK_RESERVED.*cdx-bbbbbb/);
  assert.equal(claim(task.id, CDX).status, 'claimed');
  assert.equal(claim(task.id, CDX).status, 'claimed');
  assert.throws(() => claim(task.id, AGY), /TASK_TAKEN.*cdx-bbbbbb/);
  assert.equal(create({ assignTo: 'codex' }).task.assigned_to, CDX);
  assert.equal(create({ assignTo: 'cdx' }).task.assigned_to, CDX);
  const before = store.listTasks(task.repo_key).length;
  assert.throws(() => create({ assignTo: 'ninguem' }), /PEER_NOT_FOUND/);
  assert.equal(store.listTasks(task.repo_key).length, before, 'erro não deixa tarefa criada');
});

test('tarefa sem destinatário fica com a primeira que assumir', () => {
  const { create, claim } = makeEnv();
  const { task } = create();
  assert.equal(task.assigned_to, null);
  claim(task.id, CDX);
  assert.throws(() => claim(task.id, AGY), /TASK_TAKEN.*cdx-bbbbbb/);
});

test('reservar para si mesma não avisa ninguém nem é falha', () => {
  const { create, pendingFor } = makeEnv();
  const out = create({ assignTo: CC });
  assert.equal(out.task.assigned_to, CC);
  assert.equal(out.notification, null);
  assert.equal(out.notifyError, null);
  assert.equal(pendingFor(CDX) + pendingFor(AGY), '');
});

test('entrega só pela dona, e a dona retoma depois de um pedido de ajuste', () => {
  const { store, repo, create, claim, submit } = makeEnv();
  const { task } = create({ assignTo: 'codex' });
  claim(task.id, CDX);
  assert.throws(() => submit(task.id, AGY), /TASK_NOT_OWNER/);
  submit(task.id, CDX);
  store.reviewTask({ taskId: task.id, sessionId: CC, verdict: 'changes_requested', repoPath: repo });
  assert.throws(() => claim(task.id, AGY), /TASK_TAKEN/);
  assert.equal(claim(task.id, CDX).status, 'claimed');
  submit(task.id, CDX);
  store.reviewTask({ taskId: task.id, sessionId: CC, verdict: 'approved', repoPath: repo });
  assert.throws(() => claim(task.id, CDX), /TASK_CLOSED/);
});

test('cancelar: só quem criou, avisa a dona e fecha a tarefa', () => {
  const { store, repo, create, claim, submit, cancel, pendingFor } = makeEnv();
  const { task } = create({ assignTo: 'codex' });
  claim(task.id, CDX);
  assert.throws(() => cancel(task.id, CDX), /TASK_NOT_OWNER/);
  assert.equal(cancel(task.id, CC).task.status, 'cancelled');
  assert.match(pendingFor(CDX), /TASK_UPDATE.*cancelada/);
  assert.equal(cancel(task.id, CC).notification, null, 'cancelar de novo não avisa outra vez');
  assert.throws(() => claim(task.id, CDX), /TASK_CLOSED/);
  assert.throws(() => submit(task.id, CDX), /TASK_CLOSED/);
  assert.throws(() => store.reviewTask({ taskId: task.id, sessionId: CC, verdict: 'approved', repoPath: repo }), /TASK_CLOSED/);
});

test('ferramenta: cancela, e diz quando a delegação não chega a ninguém', async () => {
  const alone = makeEnv({ peers: false });
  assert.match(await alone.mcp('bridge_task', { op: 'create', title: 't' }), /AVISO: ninguém foi avisado \(NO_PEER/);
  const env = makeEnv();
  const out = await env.mcp('bridge_task', { op: 'create', title: 't', assign_to: 'codex' });
  assert.doesNotMatch(out, /AVISO/);
  const id = /#(t_\w+)/.exec(out)[1];
  assert.match(await env.mcp('bridge_task', { op: 'cancel', task_id: id }), /TASK_CANCELLED #t_\w+ notified=cdx-bbbbbb/);
});

test('tarefa antiga com assigned_to em texto livre pode ser listada e assumida', async () => {
  const { mcp, claim, rawInsertTask } = makeEnv();
  rawInsertTask('t_alias', 'open', 'revisor');
  rawInsertTask('t_engine', 'open', 'claude');
  rawInsertTask('t_ghost', 'open', 'alguém que não existe');
  assert.match(await mcp('bridge_task', { op: 'list' }), /t_alias.*revisor/);
  assert.throws(() => claim('t_alias', AGY), /TASK_RESERVED/);
  assert.equal(claim('t_alias', CDX).assigned_to, CDX);
  assert.throws(() => claim('t_engine', AGY), /TASK_RESERVED/);
  assert.equal(claim('t_engine', CC).assigned_to, CC);
  assert.equal(claim('t_ghost', AGY).assigned_to, AGY);
});

test('cancelamento acorda a dona sem virar alerta para o usuário', () => {
  const { store, create, claim, cancel } = makeEnv();
  const { task } = create({ assignTo: CDX });
  claim(task.id, CDX);
  store.consumePendingMessages(CDX);
  cancel(task.id, CC);
  assert.equal(store.countWakeableMessages(CDX), 1);
  assert.equal(store.listNotifications({}).length, 0);
});

test('delegação sem ninguém em 5 minutos avisa quem criou, uma vez', () => {
  const { store, create, claim, pendingFor } = makeEnv();
  const waiting = create({ assignTo: CDX }).task;
  const taken = create({ assignTo: AGY }).task;
  claim(taken.id, AGY);
  create({ assignTo: CC }); // para si mesma: não foi delegada
  const at = (min) => Date.now() + min * 60000;
  assert.deepEqual(store.checkUnclaimedTasks({ nowMs: at(4) }), []);
  assert.deepEqual(store.checkUnclaimedTasks({ nowMs: at(6) }), [waiting.id]);
  assert.deepEqual(store.checkUnclaimedTasks({ nowMs: at(7) }), []);
  assert.equal(store.countWakeableMessages(CC), 1);
  assert.match(pendingFor(CC), new RegExp(`TASK_UPDATE.*${waiting.id}`));
});

test('tarefa antiga nunca assumida não gera aviso atrasado', () => {
  const { store, create } = makeEnv();
  create({ assignTo: CDX });
  assert.deepEqual(store.checkUnclaimedTasks({ nowMs: Date.now() + 2 * 3600000 }), []);
});
