import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BridgeStore } from '../src/store.mjs';
import { askUser, isQuietNow } from '../src/user-center.mjs';
import { executeBridgeAction, startDaemon } from '../src/daemon.mjs';
import { createMcpHandler } from '../src/mcp-server.mjs';
import { renderDashboardHtml } from '../src/dashboard.mjs';
import { planBrowserNotifications } from '../src/notifier.mjs';

const BRIDGE_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'bridge.mjs');
const at = (d, h, m = 0) => new Date(2099, 11, d, h, m).getTime(); // hora LOCAL, dezembro/2099 (futuro: transições preguiçosas usam o relógio real)
function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-notif-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const store = new BridgeStore(path.join(dir, 'bridge.db'));
  const agent = store.registerSession({ sessionId: 'cc-agent001', engine: 'claude', repoPath: repo });
  return { dir, repo, store, agent };
}

test('configurações do usuário têm padrões e validam horário', () => {
  const { store } = makeEnv();
  assert.deepEqual(store.getUserSettings().availability, { from: '09:00', to: '22:00' });
  assert.equal(store.getUserSettings().min_lead_min, 15);
  assert.equal(store.getUserSettings().quiet_hours.enabled, false);
  assert.equal(store.getUserSettings().notification_rules.length, 2);
  store.setUserSettings({ availability: { from: '08:30', to: '21:00' } });
  assert.equal(store.getUserSettings().availability.from, '08:30');
  assert.equal(store.getUserSettings().min_lead_min, 15);
  assert.throws(() => store.setUserSettings({ availability: { from: '25:00', to: '21:00' } }), /INVALID_SETTINGS/);
  assert.throws(() => store.setUserSettings({ min_lead_min: 5000 }), /INVALID_SETTINGS/);
});

test('notificações persistem estado e fila do aviso nativo', () => {
  const { store } = makeEnv();
  const n = store.insertNotification({ kind: 'question', from_session: 'cc-agent001', summary: 'Qual paleta?', priority: 'normal', refs: ['a.md:1-5'] });
  assert.match(n.id, /^n_/);
  assert.equal(n.status, 'pending');
  assert.deepEqual(n.refs, ['a.md:1-5']);
  assert.equal(store.listNotifications({ status: 'pending' }).length, 1);
  assert.deepEqual(store.listOsPendingNotifications().map((x) => x.id), [n.id]);
  store.markOsNotified([n.id], 123);
  assert.equal(store.listOsPendingNotifications().length, 0);
  const upd = store.updateNotification(n.id, { status: 'answered', response_text: 'azul' });
  assert.equal(upd.status, 'answered');
  assert.equal(store.listNotifications({ status: 'pending' }).length, 0);
  assert.equal(store.listNotifications({ status: 'all' }).length, 1);
});

test('banco da versão anterior abre e ganha as tabelas novas', () => {
  const { dir, store } = makeEnv();
  store.db.exec('DROP TABLE notifications; DROP TABLE user_settings;');
  store.close();
  const reopened = new BridgeStore(path.join(dir, 'bridge.db'));
  assert.equal(reopened.getSession('cc-agent001').engine, 'claude');
  assert.equal(reopened.listNotifications({ status: 'all' }).length, 0);
  assert.equal(reopened.getUserSettings().min_lead_min, 15);
});

test('regras padrão: BLOCKER e urgent viram alerta; STATUS normal não', () => {
  const { store, agent, repo } = makeEnv();
  const peer = store.registerSession({ sessionId: 'agy-peer0001', engine: 'antigravity', repoPath: repo });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'BLOCKER', summary: 'build quebrado' });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'STATUS', summary: 'ok' });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'STATUS', priority: 'urgent', summary: 'disco cheio' });
  assert.deepEqual(store.listNotifications({ status: 'pending' }).filter((n) => n.kind === 'alert').map((n) => n.summary).sort(), ['build quebrado', 'disco cheio']);
});

test('regra configurada pelo usuário: REVIEW_REQ do time medlep sem aviso nativo', () => {
  const { store, agent, repo } = makeEnv();
  const peer = store.registerSession({ sessionId: 'agy-peer0001', engine: 'antigravity', repoPath: repo });
  store.setUserSettings({ notification_rules: [{ id: 'r1', enabled: true, types: ['REVIEW_REQ'], min_priority: null, teams: ['medlep'], scopes: [], os_notify: false }] });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'REVIEW_REQ', summary: 'revisar #t_1' });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'BLOCKER', summary: 'não casa mais' });
  const alerts = store.listNotifications({ status: 'pending' }).filter((n) => n.kind === 'alert');
  assert.deepEqual(alerts.map((n) => n.summary), ['revisar #t_1']);
  assert.equal(store.listOsPendingNotifications().filter((n) => n.kind === 'alert').length, 0);
});

test('não perturbe cruza a meia-noite', () => {
  const s = { quiet_hours: { enabled: true, from: '23:00', to: '08:00' } };
  assert.equal(isQuietNow(s, at(26, 2)), true);
  assert.equal(isQuietNow(s, at(26, 12)), false);
  assert.equal(isQuietNow({ quiet_hours: { enabled: false, from: '23:00', to: '08:00' } }, at(26, 2)), false);
});

test('o Nexus nunca abre processos para notificar', () => {
  const src = fs.readFileSync(new URL('../src/notifier.mjs', import.meta.url), 'utf8');
  assert.ok(!/child_process|powershell|spawn|exec\(/i.test(src));
  const daemon = fs.readFileSync(new URL('../src/daemon.mjs', import.meta.url), 'utf8');
  assert.ok(!/powershell|EncodedCommand/i.test(daemon));
});

test('plano de avisos do navegador agrega rajadas, respeita intervalo e não perturbe', () => {
  const pending = [{ id: 'n_1', summary: 'a', from_team: 'x' }, { id: 'n_2', summary: 'b', from_team: 'x' }];
  const p1 = planBrowserNotifications({ pending, quiet: false, lastShownAt: -Infinity, now: 0, minIntervalMs: 5000 });
  assert.equal(p1.show.length, 1);
  assert.equal(p1.show[0].title, 'Nexus');
  assert.match(p1.show[0].body, /2 novas notificações/);
  assert.equal(p1.show[0].hash, '');
  assert.deepEqual(p1.markIds, ['n_1', 'n_2']);
  const p2 = planBrowserNotifications({ pending: [{ id: 'n_3', summary: 'c', from_team: 'y' }], quiet: false, lastShownAt: 0, now: 1000, minIntervalMs: 5000 });
  assert.deepEqual(p2, { show: [], markIds: [], deferred: true });
  const p3 = planBrowserNotifications({ pending: [{ id: 'n_3', summary: 'c <b>', from_team: 'y' }], quiet: false, lastShownAt: 0, now: 6000, minIntervalMs: 5000 });
  assert.deepEqual(p3.show, [{ title: 'Nexus · y', body: 'c <b>', tag: 'n_3', hash: '#n=n_3' }]);
  const p4 = planBrowserNotifications({ pending, quiet: true, lastShownAt: -Infinity, now: 0, minIntervalMs: 5000 });
  assert.deepEqual(p4, { show: [], markIds: ['n_1', 'n_2'], deferred: false });
  assert.deepEqual(planBrowserNotifications({ pending: [], quiet: false, lastShownAt: 0, now: 0 }), { show: [], markIds: [], deferred: false });
});

test('central via HTTP: listar, responder com CSRF, configurar', async () => {
  const { dir, store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Ok?' });
  store.close();
  const daemon = await startDaemon({ port: 0, dbPath: path.join(dir, 'bridge.db'), writeInfo: false });
  try {
    const base = `http://127.0.0.1:${daemon.server.address().port}`;
    const list = await (await fetch(`${base}/api/notifications?status=pending`)).json();
    assert.equal(list.pending_count, 1);
    assert.equal(list.notifications[0].id, q.notification.id);
    assert.equal(list.quiet_now, false);
    assert.deepEqual(list.to_notify.map((n) => n.id), [q.notification.id]);
    const post = (p, body, csrf) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(csrf ? { 'x-ui-csrf': csrf } : {}) }, body: JSON.stringify(body) });
    const denied = await post('/api/ui/notifications/respond', { id: q.notification.id, action: 'answer', text: 'sim' });
    assert.equal(denied.status, 403);
    const marked = await (await post('/api/ui/notifications/mark-notified', { ids: [q.notification.id] }, daemon.uiCsrfToken)).json();
    assert.equal(marked.ok, true);
    assert.equal((await (await fetch(`${base}/api/notifications?status=pending`)).json()).to_notify.length, 0);
    const ok = await (await post('/api/ui/notifications/respond', { id: q.notification.id, action: 'answer', text: 'sim' }, daemon.uiCsrfToken)).json();
    assert.equal(ok.result.notification.status, 'answered');
    const again = await post('/api/ui/notifications/respond', { id: q.notification.id, action: 'answer', text: 'sim' }, daemon.uiCsrfToken);
    assert.equal(again.status, 400);
    assert.match((await again.json()).error, /NOTIFICATION_CLOSED/);
    const set = await post('/api/ui/notification-settings', { min_lead_min: 30 }, daemon.uiCsrfToken);
    assert.equal((await set.json()).result.min_lead_min, 30);
    const settings = await (await fetch(`${base}/api/notification-settings`)).json();
    assert.equal(settings.min_lead_min, 30);
    const reply = daemon.store.findReply(q.origin_msg_id, agent.id);
    assert.equal(reply.type, 'ANSWER');
  } finally { await daemon.close(); }
});

test('mensagem do usuário pelo painel sai do escopo da máquina', async () => {
  const { dir, store, agent } = makeEnv();
  store.close();
  const daemon = await startDaemon({ port: 0, dbPath: path.join(dir, 'bridge.db'), writeInfo: false });
  try {
    const base = `http://127.0.0.1:${daemon.server.address().port}`;
    const res = await fetch(`${base}/api/ui/send-message`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-csrf': daemon.uiCsrfToken }, body: JSON.stringify({ scope: 'open-team', summary: 'manutenção às 22h' }) });
    assert.equal(res.status, 200);
    const row = daemon.store.db.prepare("SELECT from_session, from_team FROM messages WHERE to_session = ?").get(agent.id);
    assert.equal(row.from_session, 'user-owner');
    assert.equal(row.from_team, 'user');
  } finally { await daemon.close(); }
});

async function mcpCall(h, name, args) {
  const res = await h.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: res.result.content[0].text, isError: res.result.isError };
}

test('bridge_user via handler MCP: reserve, ask com espera, list e resolve', async () => {
  const { store, agent, repo } = makeEnv();
  const client = { call: async (a, p) => executeBridgeAction(store, a, p), wait: async () => ({ found: false, timed_out: true }) };
  const h = createMcpHandler({ client, engine: 'claude', defaultSessionId: agent.id, defaultRepoPath: repo });
  const tools = (await h.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;
  assert.ok(tools.some((t) => t.name === 'bridge_user'));
  const r = await mcpCall(h, 'bridge_user', { op: 'reserve', summary: 'Ouvir mix.wav', refs: ['out/mix.wav'], duration_min: 20 });
  assert.equal(r.isError, false);
  assert.match(r.text, /pending_user/);
  const id = r.text.match(/#(n_[0-9a-f]+)/)[1];
  const a = await mcpCall(h, 'bridge_user', { op: 'ask', summary: 'Pode?', wait_sec: 1 });
  assert.match(a.text, /timed_out|aguardando/i);
  const l = await mcpCall(h, 'bridge_user', { op: 'list' });
  assert.match(l.text, /Ouvir mix\.wav/);
  const done = await mcpCall(h, 'bridge_user', { op: 'resolve', notification_id: id, answer_summary: 'ok no chat' });
  assert.match(done.text, /done|answered/);
  const bad = await mcpCall(h, 'bridge_user', { op: 'reserve', summary: 'x' });
  assert.equal(bad.isError, true);
});

test('bridge_user ask devolve a resposta quando o usuário responde a tempo', async () => {
  const { store, agent, repo } = makeEnv();
  const client = {
    call: async (a, p) => executeBridgeAction(store, a, p),
    wait: async ({ replyToMsgId, sessionId }) => {
      const n = store.listNotifications({ status: 'pending' })[0];
      executeBridgeAction(store, 'notification_respond', { id: n.id, action: 'answer', text: 'Verde' });
      return { found: true, timed_out: false, reply: store.findReply(replyToMsgId, sessionId) };
    },
  };
  const h = createMcpHandler({ client, engine: 'claude', defaultSessionId: agent.id, defaultRepoPath: repo });
  const a = await mcpCall(h, 'bridge_user', { op: 'ask', summary: 'Azul ou verde?', wait_sec: 5 });
  assert.match(a.text, /Verde/);
});

test('CLI lista e responde notificações', () => {
  const { dir, store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Verde?' });
  store.close();
  const env = { ...process.env, AGY_CLAUDE_BRIDGE_HOME: dir };
  const out = execFileSync(process.execPath, [BRIDGE_BIN, 'notifications'], { env, encoding: 'utf8' });
  assert.match(out, new RegExp(`#${q.notification.id} \\[pending\\] QUESTION`));
  const res = execFileSync(process.execPath, [BRIDGE_BIN, 'respond', '--id', q.notification.id, '--answer', 'sim'], { env, encoding: 'utf8' });
  assert.match(res, /answered/);
  const all = execFileSync(process.execPath, [BRIDGE_BIN, 'notifications', '--all', '--json'], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(all)[0].status, 'answered');
  const bad = spawnSync(process.execPath, [BRIDGE_BIN, 'respond', '--id', q.notification.id, '--answer', 'x', '--dismiss'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Usage: bridge respond/);
});

test('painel contém a central de notificações e o aviso pelo navegador', () => {
  const html = renderDashboardHtml({ defaultPort: 7899, uiCsrfToken: 'abc' });
  for (const id of ['notifBell', 'notifCount', 'notifEnableBtn', 'tabNotif', 'viewNotif', 'notifPending', 'notifHistory', 'notifSettingsForm', 'setAutonomy', 'setScriptAuthor', 'setListenClaude', 'setListenCodex', 'setListenAntigravity', 'setWakeLimit']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.ok(html.includes('/api/ui/notifications/respond'));
  assert.ok(html.includes('/api/ui/notifications/mark-notified'));
  assert.ok(html.includes('function planBrowserNotifications('));
  assert.ok(html.includes("label: 'USUÁRIO'"));
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  assert.doesNotThrow(() => new Function(script), 'script do painel precisa ser JS válido');
});

test('Liberar uma reserva de atenção pelo painel fecha a notificação e avisa a IA', async () => {
  const { dir, store, agent } = makeEnv();
  store.close();
  const daemon = await startDaemon({ port: 0, dbPath: path.join(dir, 'bridge.db'), writeInfo: false });
  try {
    const base = `http://127.0.0.1:${daemon.server.address().port}`;
    const r = executeBridgeAction(daemon.store, 'user_reserve', { sessionId: agent.id, summary: 'Ver vídeo', durationMin: 30, startAt: '+3h' });
    executeBridgeAction(daemon.store, 'notification_respond', { id: r.notification.id, action: 'confirm' });
    const res = await fetch(`${base}/api/ui/cancel-reservation`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'x-ui-csrf': daemon.uiCsrfToken }, body: JSON.stringify({ id: r.reservation.id }) });
    assert.equal(res.status, 200);
    assert.notEqual(daemon.store.getNotification(r.notification.id).status, 'confirmed');
    const inbox = daemon.store.consumePendingMessages(agent.id, {});
    assert.ok(inbox.some((m) => m.type === 'USER_DENIED'), inbox.map((m) => m.type).join(','));
  } finally {
    await daemon.close();
  }
});

test('to_notify só traz itens abertos', () => {
  const { store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'A?' });
  const q2 = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'B?' });
  executeBridgeAction(store, 'notification_respond', { id: q.notification.id, action: 'answer', text: 'ok' });
  assert.deepEqual(store.listOsPendingNotifications().map((n) => n.id), [q2.notification.id]);
});
