import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../src/store.mjs';
import { isQuietNow } from '../src/user-center.mjs';
import { buildOsNotifyCommand, NotificationDispatcher } from '../src/notifier.mjs';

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

test('comando de toast do Windows não executa texto injetado', () => {
  const cmd = buildOsNotifyCommand('win32', { title: "Nexus · time'x", text: 'a"b $(rm -rf /) `x` <tag>\nlinha 2 ação', url: 'http://127.0.0.1:7899/dashboard#n=n_1' });
  assert.equal(cmd.file, 'powershell.exe');
  const i = cmd.args.indexOf('-EncodedCommand');
  const script = Buffer.from(cmd.args[i + 1], 'base64').toString('utf16le');
  assert.ok(!script.includes('$(rm'), 'texto não pode aparecer fora de literal');
  assert.ok(script.includes("time''x"));
  assert.ok(script.includes('&lt;tag&gt;'));
  assert.ok(script.includes('ação'));
  const linux = buildOsNotifyCommand('linux', { title: 'T', text: 'x', url: 'u' });
  assert.deepEqual(linux, { file: 'notify-send', args: ['T', 'x'] });
  const mac = buildOsNotifyCommand('darwin', { title: 'T"', text: 'a\\b', url: 'u' });
  assert.equal(mac.file, 'osascript');
  assert.match(mac.args[1], /T\\"/);
});

test('dispatcher agrega rajadas e respeita intervalo', () => {
  const sent = []; let t = 0;
  const d = new NotificationDispatcher({ send: (n) => sent.push(n), now: () => t, minIntervalMs: 5000, port: 7899 });
  d.enqueue({ id: 'n_1', summary: 'a', from_team: 'x' }); d.enqueue({ id: 'n_2', summary: 'b', from_team: 'x' });
  d.flush(); assert.equal(sent.length, 1); assert.match(sent[0].text, /2 novas notificações/);
  assert.equal(sent[0].url, 'http://127.0.0.1:7899/dashboard');
  d.enqueue({ id: 'n_3', summary: 'c', from_team: 'x' }); t = 1000; d.flush(); assert.equal(sent.length, 1);
  t = 6000; d.flush(); assert.equal(sent.length, 2); assert.match(sent[1].url, /#n=n_3$/);
  assert.equal(sent[1].title, 'Nexus · x');
});
