import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../src/store.mjs';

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
