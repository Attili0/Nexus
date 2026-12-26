import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUserPresetRequests,
  findEarliestUserSlot,
  isWithinDailyWindow,
  parseResourceSpecs,
} from '../src/resources.mjs';
import { BridgeStore } from '../src/store.mjs';
import { askUser, requestUserReservation, respondToNotification, resolveNotification, cancelUserItem, listUserItems } from '../src/user-center.mjs';

const SIM_CAPS = { gpuCount: 2, gpuIds: ['gpu:0', 'gpu:1'], ramTotalMb: 32768, ramReservableMb: 16384, cpuCores: 16, netCapacityPct: 100, diskCapacityPct: 100 };
const at = (d, h, m = 0) => new Date(2099, 11, d, h, m).getTime(); // hora LOCAL, dezembro/2099 (futuro: transições preguiçosas usam o relógio real)
function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-user-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const store = new BridgeStore(path.join(dir, 'bridge.db'));
  const agent = store.registerSession({ sessionId: 'cc-agent001', engine: 'claude', repoPath: repo });
  return { dir, repo, store, agent };
}

test('recurso user tem capacidade 1 e entra nos presets do usuário', () => {
  const { fixed } = parseResourceSpecs(['user'], SIM_CAPS);
  assert.deepEqual(fixed[0], { resource: 'user', kind: 'user', amount: 1, capacity: 1, unit: 'slot' });
  assert.ok(buildUserPresetRequests('gaming', SIM_CAPS).some((r) => r.resource === 'user'));
  assert.ok(buildUserPresetRequests('exclusive', SIM_CAPS).some((r) => r.resource === 'user'));
});

test('janela diária, inclusive cruzando a meia-noite', () => {
  assert.equal(isWithinDailyWindow(at(26, 10), { from: '09:00', to: '22:00' }), true);
  assert.equal(isWithinDailyWindow(at(26, 23), { from: '09:00', to: '22:00' }), false);
  assert.equal(isWithinDailyWindow(at(26, 1), { from: '20:00', to: '02:00' }), true);
  assert.equal(isWithinDailyWindow(at(26, 12), { from: '20:00', to: '02:00' }), false);
});

const base = { availability: { from: '09:00', to: '22:00' }, quietHours: { enabled: false, from: '23:00', to: '08:00' }, minLeadMin: 15 };

test('findEarliestUserSlot respeita antecedência, janela e ocupação', () => {
  const now = at(26, 10);
  const s1 = findEarliestUserSlot({ ...base, earliestStartMs: now, durationMs: 45 * 60000, existingReservations: [], nowMs: now });
  assert.equal(s1.startAt, at(26, 10, 15));
  assert.equal(s1.adjusted, true);
  const s2 = findEarliestUserSlot({ ...base, earliestStartMs: at(26, 21, 30), durationMs: 60 * 60000, existingReservations: [], nowMs: now });
  assert.equal(s2.startAt, at(27, 9)); // não cabe antes das 22:00 → dia seguinte
  const busy = [{ id: 'x', status: 'pending_user', start_at: at(26, 10, 15), end_at: at(26, 11), resources_json: JSON.stringify([{ resource: 'user', amount: 1 }]) }];
  const s3 = findEarliestUserSlot({ ...base, earliestStartMs: now, durationMs: 30 * 60000, existingReservations: busy, nowMs: now });
  assert.equal(s3.startAt, at(26, 11));
});

test('findEarliestUserSlot evita o não perturbe e janela que cruza a meia-noite', () => {
  const now = at(26, 19);
  const night = { availability: { from: '20:00', to: '02:00' }, quietHours: { enabled: true, from: '23:00', to: '08:00' }, minLeadMin: 15 };
  const s = findEarliestUserSlot({ ...night, earliestStartMs: at(26, 22, 30), durationMs: 60 * 60000, existingReservations: [], nowMs: now });
  assert.equal(s.startAt, at(27, 20)); // 22:30–23:30 invade o não perturbe → próxima abertura
  const s2 = findEarliestUserSlot({ ...night, quietHours: { enabled: false, from: '23:00', to: '08:00' }, earliestStartMs: at(26, 23, 30), durationMs: 60 * 60000, existingReservations: [], nowMs: now });
  assert.equal(s2.startAt, at(26, 23, 30)); // 23:30–00:30 dentro da janela noturna
});

test('findEarliestUserSlot rejeita duração maior que a janela', () => {
  assert.throws(() => findEarliestUserSlot({ ...base, earliestStartMs: at(26, 10), durationMs: 14 * 3600000, existingReservations: [], nowMs: at(26, 10) }), /USER_WINDOW_TOO_SHORT/);
});


test('IA pede horário: nasce pending_user e o usuário confirma', () => {
  const { store, agent } = makeEnv();
  const now = at(26, 10);
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Assistir cena3.mp4', refs: ['renders/cena3.mp4'], durationMin: 45, nowMs: now });
  assert.equal(r.reservation.status, 'pending_user');
  assert.equal(r.reservation.start_at, at(26, 10, 15));
  assert.equal(r.notification.kind, 'reservation_request');
  assert.deepEqual(r.notification.refs, ['renders/cena3.mp4']);
  const out = respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: now });
  assert.equal(out.reservation.status, 'scheduled');
  const inbox = store.consumePendingMessages(agent.id);
  assert.equal(inbox[0].type, 'USER_CONFIRMED');
});

test('usuário nega com motivo', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Ler capítulo', durationMin: 30, nowMs: at(26, 10) });
  const out = respondToNotification(store, { id: r.notification.id, action: 'deny', text: 'sem tempo hoje', nowMs: at(26, 10) });
  assert.equal(out.reservation.status, 'denied');
  assert.equal(out.notification.status, 'denied');
  const msg = store.consumePendingMessages(agent.id)[0];
  assert.equal(msg.type, 'USER_DENIED');
  assert.match(msg.summary, /sem tempo hoje/);
});

test('propor outro horário confirma no novo horário, mesmo fora da janela', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Testar fase 2', durationMin: 60, nowMs: at(26, 10) });
  const out = respondToNotification(store, { id: r.notification.id, action: 'reschedule', startAt: at(26, 23), nowMs: at(26, 10) });
  assert.equal(out.reservation.status, 'scheduled');
  assert.equal(out.reservation.start_at, at(26, 23));
  assert.equal(store.consumePendingMessages(agent.id)[0].type, 'USER_RESCHEDULED');
  const again = respondToNotification(store, { id: r.notification.id, action: 'reschedule', startAt: '27/12 14:00', durationMin: 90, nowMs: at(26, 11) });
  assert.equal(again.reservation.start_at, at(27, 14));
  assert.equal(again.reservation.end_at, at(27, 15, 30));
});

test('pergunta respondida volta como ANSWER encadeada', () => {
  const { store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Azul ou verde?', nowMs: at(26, 10) });
  respondToNotification(store, { id: q.notification.id, action: 'answer', text: 'Verde', nowMs: at(26, 10, 5) });
  const reply = store.findReply(q.origin_msg_id, agent.id);
  assert.equal(reply.type, 'ANSWER');
  assert.match(reply.summary + (reply.body_inline || ''), /Verde/);
});

test('responder item já fechado não duplica mensagem', () => {
  const { store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Ok?', nowMs: at(26, 10) });
  respondToNotification(store, { id: q.notification.id, action: 'answer', text: 'sim', nowMs: at(26, 10) });
  assert.throws(() => respondToNotification(store, { id: q.notification.id, action: 'answer', text: 'sim', nowMs: at(26, 10) }), /NOTIFICATION_CLOSED/);
  assert.equal(store.consumePendingMessages(agent.id).length, 1);
});

test('duas IAs não seguram o mesmo horário do usuário', () => {
  const { store, agent, repo } = makeEnv();
  const other = store.registerSession({ sessionId: 'cdx-agent002', engine: 'codex', repoPath: repo });
  const a = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  const b = requestUserReservation(store, { sessionId: other.id, summary: 'B', durationMin: 30, nowMs: at(26, 10) });
  assert.equal(b.reservation.start_at, a.reservation.end_at);
});

test('IA resolve quando o usuário respondeu no chat e pode cancelar o que pediu', () => {
  const { store, agent, repo } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  const n = resolveNotification(store, { sessionId: agent.id, notificationId: r.notification.id, answerSummary: 'disse que está ok', nowMs: at(26, 10, 30) });
  assert.equal(n.status, 'done');
  assert.equal(store.getReservation(r.reservation.id).status, 'completed');
  const other = store.registerSession({ sessionId: 'cdx-agent002', engine: 'codex', repoPath: repo });
  const q = askUser(store, { sessionId: agent.id, kind: 'request', summary: 'Aprovar design', nowMs: at(26, 10) });
  assert.throws(() => cancelUserItem(store, { sessionId: other.id, notificationId: q.notification.id }), /NOT_OWNER/);
  assert.equal(cancelUserItem(store, { sessionId: agent.id, notificationId: q.notification.id }).status, 'dismissed');
  assert.equal(listUserItems(store, { sessionId: agent.id }).length, 2);
  assert.ok(listUserItems(store, { sessionId: agent.id }).find((x) => x.reservation).reservation.id);
});

test('pedido sem resposta expira no início; confirmado vira in_use e depois timeout', () => {
  const { store, agent } = makeEnv();
  const a = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  store.advanceUserReservations(at(26, 10, 16));
  assert.equal(store.getReservation(a.reservation.id).status, 'expired');
  assert.equal(store.getNotification(a.notification.id).status, 'expired');
  const b = requestUserReservation(store, { sessionId: agent.id, summary: 'B', durationMin: 30, nowMs: at(26, 11) });
  respondToNotification(store, { id: b.notification.id, action: 'confirm', nowMs: at(26, 11) });
  store.advanceUserReservations(b.reservation.start_at);
  assert.equal(store.getReservation(b.reservation.id).status, 'in_use');
  store.advanceUserReservations(b.reservation.end_at + 1);
  assert.equal(store.getReservation(b.reservation.id).status, 'completed');
  const types = store.consumePendingMessages(agent.id).map((m) => m.type);
  assert.ok(types.includes('USER_EXPIRED') && types.includes('USER_TIMEOUT'));
  respondToNotification(store, { id: b.notification.id, action: 'done', text: 'visto', nowMs: b.reservation.end_at + 60000 });
});

test('lembrete ao usuário 10 min antes', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, startAt: at(26, 15), nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  store.advanceUserReservations(at(26, 14, 49));
  assert.ok(!store.listNotifications({ status: 'pending' }).some((n) => n.kind === 'reminder'));
  store.advanceUserReservations(at(26, 14, 51));
  store.advanceUserReservations(at(26, 14, 52));
  const reminders = store.listNotifications({ status: 'pending' }).filter((n) => n.kind === 'reminder' && n.reservation_id === r.reservation.id);
  assert.equal(reminders.length, 1);
});

test('IA não mexe no horário do usuário via bridge_resource', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  assert.throws(() => store.extendReservation({ reservationId: r.reservation.id, extraMin: 30, sessionId: agent.id, caps: SIM_CAPS }), /USER_RESOURCE_READONLY/);
  assert.throws(() => store.activateReservation({ reservationId: r.reservation.id, sessionId: agent.id, caps: SIM_CAPS }), /USER_RESOURCE_READONLY/);
  assert.throws(() => store.releaseReservation({ reservationId: r.reservation.id, sessionId: agent.id, caps: SIM_CAPS }), /USER_RESOURCE_READONLY/);
});

test('extend de outra IA não move o compromisso do usuário', () => {
  const { store, agent, repo } = makeEnv();
  const now = at(26, 10);
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, startAt: at(26, 12), nowMs: now });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: now });
  const gpu = store.reserveResources({ sessionId: agent.id, repoPath: repo, resources: ['gpu:0'], startAt: at(26, 11), durationMin: 60, caps: SIM_CAPS, nowMs: now });
  store.extendReservation({ reservationId: gpu.reservation.id, extraMin: 120, sessionId: agent.id, caps: SIM_CAPS, nowMs: now });
  assert.equal(store.getReservation(r.reservation.id).start_at, at(26, 12));
});

test('reserva de jogo sobre compromisso confirmado devolve para pending_user', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, startAt: at(26, 15), nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  store.reserveResources({ ownerType: 'user', preset: 'gaming', startAt: at(26, 14, 30), durationMin: 120, caps: SIM_CAPS, nowMs: at(26, 10) });
  const moved = store.getReservation(r.reservation.id);
  assert.equal(moved.status, 'pending_user');
  assert.ok(moved.start_at >= at(26, 16, 30));
  const pending = store.listNotifications({ status: 'pending' }).filter((n) => n.kind === 'reservation_request' && n.reservation_id === r.reservation.id);
  assert.equal(pending.length, 1);
  assert.ok(store.consumePendingMessages(agent.id).some((m) => m.type === 'RESOURCE_DELAYED'));
});

test('sweep ignora reservas do usuário', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  store.sweepAbandonedReservations({ caps: SIM_CAPS, nowMs: r.reservation.start_at + 20 * 60000, hardwareSnapshot: { gpus: [] } });
  assert.notEqual(store.getReservation(r.reservation.id).status, 'reclaimed');
});

// --- Correções da revisão final -------------------------------------------

test('IA não reserva o tempo do usuário por bridge_resource (só por bridge_user)', () => {
  const { store, agent } = makeEnv();
  assert.throws(() => store.reserveResources({ sessionId: agent.id, resources: ['user'], startAt: at(26, 15), durationMin: 30, caps: SIM_CAPS, nowMs: at(26, 10) }), /USER_RESOURCE_VIA_BRIDGE_USER/);
  assert.throws(() => store.reserveResources({ sessionId: agent.id, resources: ['gpu:0', 'user:attention'], startAt: at(26, 15), durationMin: 30, caps: SIM_CAPS, nowMs: at(26, 10) }), /USER_RESOURCE_VIA_BRIDGE_USER/);
  assert.equal(store.listNotifications({ status: 'all' }).length, 0);
  const own = store.reserveResources({ ownerType: 'user', preset: 'custom', resources: ['user'], startAt: at(26, 15), durationMin: 30, caps: SIM_CAPS, nowMs: at(26, 10) });
  assert.equal(own.reservation.status, 'scheduled');
});

test('handoff não manda a IA ativar um horário de atenção do usuário', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Assistir', durationMin: 30, startAt: at(26, 11), nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  const mine = store.reserveResources({ ownerType: 'user', preset: 'custom', resources: ['user'], startAt: at(26, 10, 20), durationMin: 30, caps: SIM_CAPS, nowMs: at(26, 10, 20) });
  const rel = store.releaseReservation({ reservationId: mine.reservation.id, status: 'cancelled', force: true, caps: SIM_CAPS, nowMs: at(26, 10, 30) });
  assert.ok(!rel.handoffs.some((h) => h.reservation_id === r.reservation.id || h.next_id === r.reservation.id || JSON.stringify(h).includes(r.reservation.id)));
});

test('remarcar para um horário que já terminou é recusado', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Ler', durationMin: 30, nowMs: at(26, 10) });
  assert.throws(() => respondToNotification(store, { id: r.notification.id, action: 'reschedule', startAt: at(25, 15), nowMs: at(26, 10) }), /INVALID_TIME/);
  const ok = respondToNotification(store, { id: r.notification.id, action: 'reschedule', startAt: at(26, 9, 50), durationMin: 30, nowMs: at(26, 10) });
  assert.equal(ok.reservation.status, 'scheduled', 'começo no passado com fim no futuro continua válido');
});

test('resposta longa do usuário chega inteira à IA', () => {
  const { store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Detalhes?', nowMs: at(26, 10) });
  const note = `${'x'.repeat(299)}Z`;
  const out = respondToNotification(store, { id: q.notification.id, action: 'answer', text: note, nowMs: at(26, 10, 1) });
  const msg = out.messages[0];
  assert.ok(msg.compact.includes(note), 'o texto inteiro do usuário precisa chegar à IA');
});

test('lembrete sai da central quando a reserva começa ou é cancelada', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Ouvir mix', durationMin: 30, startAt: at(26, 11), nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  store.advanceUserReservations(at(26, 10, 55));
  const reminder = store.listNotifications({ status: 'pending' }).find((n) => n.kind === 'reminder');
  assert.ok(reminder);
  store.advanceUserReservations(at(26, 11, 1));
  assert.equal(store.getNotification(reminder.id).status, 'dismissed');
});

test('cancelar depois do fim não reescreve uma reserva concluída', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Testar', durationMin: 30, startAt: at(26, 11), nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  store.advanceUserReservations(at(26, 11, 1));
  store.advanceUserReservations(at(26, 11, 40));
  assert.throws(() => respondToNotification(store, { id: r.notification.id, action: 'cancel', nowMs: at(26, 11, 45) }), /INVALID_ACTION|NOTIFICATION_CLOSED/);
  assert.equal(store.getReservation(r.reservation.id).status, 'completed');
});

test('advanceUserReservations devolve as mensagens enviadas às IAs', () => {
  const { store, agent } = makeEnv();
  requestUserReservation(store, { sessionId: agent.id, summary: 'Ver', durationMin: 30, startAt: at(26, 11), nowMs: at(26, 10) });
  const out = store.advanceUserReservations(at(26, 11, 1));
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].type, 'USER_EXPIRED');
});

test('banco da versão anterior abre, migra e preserva os dados', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-old-'));
  const dbPath = path.join(dir, 'bridge.db');
  const s1 = new BridgeStore(dbPath);
  s1.registerSession({ sessionId: 'cc-legacy01', engine: 'claude', repoPath: dir });
  s1.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec('DROP TABLE notifications; DROP TABLE user_settings;');
  raw.close();
  const s2 = new BridgeStore(dbPath);
  assert.equal(s2.getSession('cc-legacy01').engine, 'claude');
  assert.equal(s2.getUserSettings().min_lead_min, 15);
  assert.equal(s2.listNotifications({ status: 'all' }).length, 0);
  s2.close();
});
