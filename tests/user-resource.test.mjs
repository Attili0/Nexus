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

const SIM_CAPS = { gpuCount: 2, gpuIds: ['gpu:0', 'gpu:1'], ramTotalMb: 32768, ramReservableMb: 16384, cpuCores: 16, netCapacityPct: 100, diskCapacityPct: 100 };
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(); // hora LOCAL, dezembro/2026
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

