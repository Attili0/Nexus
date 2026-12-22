import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HardwareMonitor, isGpuIdleForSweep } from '../src/hardware.mjs';
import {
  formatLocalShort,
  parseResourceSpecs,
  parseTimeInput,
} from '../src/resources.mjs';
import { BridgeStore } from '../src/store.mjs';
import { startDaemon } from '../src/daemon.mjs';

const SIM_CAPS = {
  gpuCount: 2,
  gpuIds: ['gpu:0', 'gpu:1'],
  ramTotalMb: 32768,
  ramReservableMb: 16384, // 16 GB reservable
  cpuCores: 16,
  netCapacityPct: 100,
  diskCapacityPct: 100,
};

function makeMultiTeamEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-res-'));
  const repoA = path.join(dir, 'qwen4-audio');
  const repoB = path.join(dir, 'medlep');
  const repoC = path.join(dir, 'web-ui');
  for (const r of [repoA, repoB, repoC]) {
    fs.mkdirSync(path.join(r, '.git', 'info'), { recursive: true });
  }
  const dbPath = path.join(dir, 'bridge.db');
  return { dir, repoA, repoB, repoC, dbPath };
}

test('HardwareMonitor probes real local CPU, RAM, disk, and GPU topology with caching', () => {
  const mon = new HardwareMonitor({ cacheMs: 5000 });
  const snap1 = mon.getSnapshot({ recordHistory: true });
  const snap2 = mon.getSnapshot();
  assert.equal(snap1.timestamp, snap2.timestamp, 'Expected cached snapshot');
  assert.ok(snap1.cpu.logicalCores >= 1);
  assert.ok(snap1.ram.totalMb > 0 && snap1.ram.reservableMb > 0);
  assert.ok(snap1.disk.totalGb > 0);
  assert.ok(snap1.gpus.length >= 1);
  assert.equal(mon.getHistory().length, 1);

  // Windows WDDM ~650 MiB VRAM idle desktop should be considered idle for Rule 8 sweep
  assert.equal(isGpuIdleForSweep({ simulated: false, memoryTotalMb: 4096, memoryUsedMb: 650, utilizationPct: 5 }), true);
  assert.equal(isGpuIdleForSweep({ simulated: false, memoryTotalMb: 4096, memoryUsedMb: 3200, utilizationPct: 85 }), false);
});

test('parseTimeInput handles DD/MM HH:MM, relative offsets, now, and auto', () => {
  const ref = new Date(2026, 11, 22, 10, 0, 0, 0).getTime();
  assert.equal(parseTimeInput('auto', ref), null);
  assert.equal(parseTimeInput('now', ref), ref);
  assert.equal(parseTimeInput('+30m', ref), ref + 30 * 60000);
  assert.equal(parseTimeInput('+2h', ref), ref + 2 * 3600000);
  const br = parseTimeInput('22/12 14:30', ref);
  assert.equal(formatLocalShort(br), '22/12 14:30');
  const parsed = parseResourceSpecs(['gpu:0', 'ram:8GB', 'cpu:heavy', 'net:80'], SIM_CAPS);
  assert.equal(parsed.fixed.length, 4);
  assert.equal(parsed.fixed.find((r) => r.resource === 'ram').amount, 8192);
  assert.equal(parsed.fixed.find((r) => r.resource === 'cpu').amount, 12);
});

test('elastic 1_or_2 GPU allocation, gap-packing, additive RAM OOM prevention, and multi-GPU handoff', () => {
  const { dir, repoA, repoB, repoC, dbPath } = makeMultiTeamEnv();
  const store = new BridgeStore(dbPath);
  const t0 = new Date(2026, 11, 22, 9, 0, 0, 0).getTime();

  try {
    store.registerSession({ sessionId: 'cc-a', engine: 'claude', repoPath: repoA, teamName: 'qwen4-audio' });
    store.registerSession({ sessionId: 'cc-b', engine: 'claude', repoPath: repoB, teamName: 'medlep' });
    store.registerSession({ sessionId: 'cc-c', engine: 'claude', repoPath: repoC, teamName: 'web-ui' });

    // 1. No competing GPU demand -> 1_or_2 picks BOTH GPUs!
    const solo = store.reserveResources({
      sessionId: 'cc-a',
      resources: ['gpu:auto'],
      gpuReq: '1_or_2',
      durationMin: 120,
      startAt: 'now',
      reason: 'solo dual GPU',
      caps: SIM_CAPS,
      nowMs: t0,
    });
    assert.equal(solo.resources.filter((r) => r.kind === 'gpu').length, 2);
    assert.equal(solo.env_hint, 'CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=0,1');
    store.releaseReservation({ reservationId: solo.reservation.id, status: 'cancelled', sessionId: 'cc-a', caps: SIM_CAPS, nowMs: t0 });

    // 2. Classic example from `horários de uso das gpus.md`:
    //    A: GPU 1 (09:00-11:00)
    //    B: GPU 2 (09:00-10:00)
    //    C: GPU 1 & 2 (auto -> 11:00-13:00)
    //    D: GPU auto (1h, competing profile -> picks 1 GPU -> packs into GPU 2 hole 10:00-11:00!)
    store.setResourceProfile({ sessionId: 'cc-b', gpuReq: '1' });
    store.setResourceProfile({ sessionId: 'cc-c', gpuReq: '2' });

    const rA = store.reserveResources({ sessionId: 'cc-a', resources: ['gpu:0'], startAt: t0, durationMin: 120, caps: SIM_CAPS, nowMs: t0 });
    const rB = store.reserveResources({ sessionId: 'cc-b', resources: ['gpu:1'], startAt: t0, durationMin: 60, caps: SIM_CAPS, nowMs: t0 });
    const rC = store.reserveResources({ sessionId: 'cc-c', resources: ['gpu:all'], startAt: 'auto', durationMin: 120, caps: SIM_CAPS, nowMs: t0 });
    assert.equal(formatLocalShort(rC.reservation.start_at), '22/12 11:00');
    assert.equal(formatLocalShort(rC.reservation.end_at), '22/12 13:00');

    const rD = store.reserveResources({ sessionId: 'cc-b', resources: ['gpu:auto'], gpuReq: '1_or_2', startAt: 'auto', durationMin: 60, caps: SIM_CAPS, nowMs: t0 });
    assert.equal(rD.resources.length, 1);
    assert.equal(rD.resources[0].resource, 'gpu:1');
    assert.equal(formatLocalShort(rD.reservation.start_at), '22/12 10:00');
    assert.equal(formatLocalShort(rD.reservation.end_at), '22/12 11:00');

    // 3. Emergency extend on A (+30m -> 11:30) ripple-shifts C to 11:30-13:30 without touching B or D!
    store.activateReservation({ reservationId: rA.reservation.id, sessionId: 'cc-a', caps: SIM_CAPS, nowMs: t0 });
    const ext = store.extendReservation({ reservationId: rA.reservation.id, extraMin: 30, sessionId: 'cc-a', caps: SIM_CAPS, nowMs: t0 });
    assert.equal(formatLocalShort(ext.reservation.end_at), '22/12 11:30');
    assert.equal(ext.shifted.length, 1);
    assert.equal(ext.shifted[0].reservation.id, rC.reservation.id);
    assert.equal(formatLocalShort(ext.shifted[0].newStart), '22/12 11:30');
    assert.equal(formatLocalShort(store.getReservation(rD.reservation.id).start_at), '22/12 10:00');

    // 4. Multi-GPU partial release handoff: release A -> C notified WAIT(gpu:1); release B & D -> C notified READY!
    const relA = store.releaseReservation({ reservationId: rA.reservation.id, sessionId: 'cc-a', caps: SIM_CAPS, nowMs: t0 + 30 * 60000 });
    assert.equal(relA.handoffs[0].next_reservation_id, rC.reservation.id);
    assert.equal(relA.handoffs[0].ready, false);

    store.releaseReservation({ reservationId: rB.reservation.id, sessionId: 'cc-b', caps: SIM_CAPS, nowMs: t0 + 30 * 60000 });
    const relD = store.releaseReservation({ reservationId: rD.reservation.id, status: 'cancelled', sessionId: 'cc-b', caps: SIM_CAPS, nowMs: t0 + 30 * 60000 });
    assert.equal(relD.handoffs[0].ready, true);

    // 5. Additive RAM OOM guard: two 10GB jobs on 16GB reservable RAM MUST NOT overlap!
    const ram1 = store.reserveResources({ sessionId: 'cc-a', resources: ['ram:10GB'], startAt: t0, durationMin: 60, caps: SIM_CAPS, nowMs: t0 });
    assert.throws(() => {
      store.reserveResources({ sessionId: 'cc-b', resources: ['ram:10GB'], startAt: t0, durationMin: 60, caps: SIM_CAPS, nowMs: t0 });
    }, /RESOURCE_CONFLICT/);
    // A 6GB job DOES fit concurrently (10 + 6 = 16 <= 16)
    const ramFit = store.reserveResources({ sessionId: 'cc-c', resources: ['ram:6GB'], startAt: t0, durationMin: 60, caps: SIM_CAPS, nowMs: t0 });
    assert.ok(ramFit.reservation.id);
    store.releaseReservation({ reservationId: ram1.reservation.id, sessionId: 'cc-a', caps: SIM_CAPS, nowMs: t0 });
    store.releaseReservation({ reservationId: ramFit.reservation.id, sessionId: 'cc-c', caps: SIM_CAPS, nowMs: t0 });
  } finally {
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp lock */ }
  }
});

test('User priority gaming reservation preempts/shifts agents and blocks agent extend encroachment', () => {
  const { dir, repoA, dbPath } = makeMultiTeamEnv();
  const store = new BridgeStore(dbPath);
  const t0 = new Date(2026, 11, 22, 18, 0, 0, 0).getTime();

  try {
    store.registerSession({ sessionId: 'cc-a', engine: 'claude', repoPath: repoA, teamName: 'qwen4-audio' });
    const ag = store.reserveResources({
      sessionId: 'cc-a',
      resources: ['gpu:0', 'ram:4GB'],
      startAt: t0 + 30 * 60000,
      durationMin: 60,
      reason: 'treino',
      caps: SIM_CAPS,
      nowMs: t0,
    });

    // User reserves gaming preset starting at 18:00 for 2h (18:00-20:00)
    const usr = store.reserveResources({
      ownerType: 'user',
      preset: 'gaming',
      startAt: t0,
      durationMin: 120,
      reason: 'Jogando',
      caps: SIM_CAPS,
      nowMs: t0,
    });
    assert.equal(usr.reservation.owner_type, 'user');
    assert.equal(usr.reservation.status, 'in_use');
    assert.equal(usr.shifted.length, 1);
    assert.equal(formatLocalShort(store.getReservation(ag.reservation.id).start_at), '22/12 20:00');

    // Agent reservation BEFORE user slot cannot extend into user's gaming window
    const early = store.reserveResources({
      sessionId: 'cc-a',
      resources: ['gpu:0'],
      startAt: t0 - 60 * 60000,
      durationMin: 55,
      caps: SIM_CAPS,
      nowMs: t0 - 60 * 60000,
    });
    assert.throws(() => {
      store.extendReservation({ reservationId: early.reservation.id, extraMin: 30, sessionId: 'cc-a', caps: SIM_CAPS, nowMs: t0 - 10 * 60000 });
    }, /USER_PRIORITY_CONFLICT/);

    // Rule 8 two-phase abandoned sweep (challenge -> wait grace -> reclaim when GPU idle)
    const overdue = store.reserveResources({
      sessionId: 'cc-a',
      resources: ['gpu:1'],
      startAt: t0 + 180 * 60000,
      durationMin: 30,
      caps: SIM_CAPS,
      nowMs: t0,
    });
    const sweep1 = store.sweepAbandonedReservations({
      hardwareSnapshot: { gpus: [{ id: 'gpu:1', simulated: false, memoryTotalMb: 24576, memoryUsedMb: 500, utilizationPct: 2 }] },
      caps: SIM_CAPS,
      nowMs: t0 + 200 * 60000, // 20m past scheduled start
      challengeGraceMs: 600000,
    });
    assert.ok(sweep1.challenged.includes(overdue.reservation.id));
    assert.equal(sweep1.reclaimed.length, 0);

    const sweep2 = store.sweepAbandonedReservations({
      hardwareSnapshot: { gpus: [{ id: 'gpu:1', simulated: false, memoryTotalMb: 24576, memoryUsedMb: 500, utilizationPct: 2 }] },
      caps: SIM_CAPS,
      nowMs: t0 + 215 * 60000, // 15m after challenge
      challengeGraceMs: 600000,
    });
    assert.ok(sweep2.reclaimed.includes(overdue.reservation.id));
  } finally {
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp lock */ }
  }
});

test('cross-team (isolated) and open-team (all teams) messaging + CSRF-protected /api/ui endpoints', async () => {
  const { dir, repoA, repoB, repoC, dbPath } = makeMultiTeamEnv();
  const daemon = await startDaemon({ port: 0, dbPath, writeInfo: false });
  const { store, info, uiCsrfToken } = daemon;

  try {
    store.registerSession({ sessionId: 'cc-qwen', engine: 'claude', repoPath: repoA, teamName: 'qwen4-audio' });
    store.registerSession({ sessionId: 'cc-med', engine: 'claude', repoPath: repoB, teamName: 'medlep' });
    store.registerSession({ sessionId: 'agy-med', engine: 'antigravity', repoPath: repoB, teamName: 'medlep' });
    store.registerSession({ sessionId: 'cc-ui', engine: 'claude', repoPath: repoC, teamName: 'web-ui' });

    // Cross-team: qwen4-audio -> medlep (web-ui MUST NOT receive it!)
    const cross = store.sendMessage({
      repoPath: repoA,
      fromSessionId: 'cc-qwen',
      scope: 'cross-team',
      targetTeam: 'medlep',
      type: 'QUESTION',
      summary: 'GPU 2 free at 11:00?',
    });
    assert.equal(cross.scope, 'cross-team');
    assert.equal(store.countPendingMessages('cc-med'), 1);
    assert.equal(store.countPendingMessages('agy-med'), 1);
    assert.equal(store.countPendingMessages('cc-ui'), 0);

    // Open-team: qwen4-audio -> ALL active teams (medlep + web-ui)
    const open = store.sendMessage({
      repoPath: repoA,
      fromSessionId: 'cc-qwen',
      scope: 'open-team',
      type: 'STATUS',
      summary: 'Thermal monitor restarted on host',
    });
    assert.equal(open.scope, 'open-team');
    assert.equal(store.countPendingMessages('cc-ui'), 1);
    assert.equal(store.countPendingMessages('cc-med'), 2);
    assert.equal(store.countPendingMessages('cc-qwen'), 0);

    // CSRF protection on /api/ui/reserve-user
    const blocked = await fetch(`http://127.0.0.1:${info.port}/api/ui/reserve-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'gaming', durationMin: 60 }),
    });
    assert.equal(blocked.status, 403);

    const allowed = await fetch(`http://127.0.0.1:${info.port}/api/ui/reserve-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ui-csrf': uiCsrfToken },
      body: JSON.stringify({ preset: 'gaming', durationMin: 60, reason: 'CS2 match' }),
    }).then((r) => r.json());
    assert.equal(allowed.ok, true);

    const machine = await fetch(`http://127.0.0.1:${info.port}/api/machine`).then((r) => r.json());
    assert.equal(machine.teams.length, 3);
    assert.ok(machine.reservations.some((r) => r.owner_type === 'user'));
  } finally {
    await daemon.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp lock */ }
  }
});
