export const GPU_REQ_VALUES = Object.freeze(['0', '1', '2', '1_or_2']);
export const THREE_HOURS_MIN = 180;
export const ABANDON_START_GRACE_MS = 15 * 60 * 1000;
export const ABANDON_CHALLENGE_GRACE_MS = 10 * 60 * 1000;
export const START_REMINDER_LEAD_MS = 10 * 60 * 1000;
export const END_REMINDER_LONG_LEAD_MS = 30 * 60 * 1000;
export const END_REMINDER_SHORT_LEAD_MS = 10 * 60 * 1000;

export const USER_PRIORITY_LEVEL = 100;
export const ACTIVE_RESERVATION_STATUSES = Object.freeze(['scheduled', 'in_use', 'pending_user']);
export const USER_RESOURCE = 'user';
const USER_SLOT_SEARCH_DAYS = 14;
export const AGENT_PRIORITY_LEVEL = 10;

export function getDefaultMachineCaps() {
  const gpuCount = Math.max(1, Number(process.env.AGY_BRIDGE_GPU_COUNT || 2));
  const gpuIds = Array.from({ length: gpuCount }, (_, i) => `gpu:${i}`);
  return {
    gpuCount,
    gpuIds,
    ramTotalMb: 16384,
    ramReservableMb: Math.max(1024, Number(process.env.AGY_BRIDGE_RAM_RESERVABLE_MB || 13312)),
    cpuCores: Math.max(2, Number(process.env.AGY_BRIDGE_CPU_CORES || 8)),
    netCapacityPct: 100,
    diskCapacityPct: 100,
  };
}

/**
 * Parse flexible time input into epoch ms (or null when "auto").
 * Supports: "auto"/null, "now", "+30m", "+2h", Unix ms, ISO-8601, and "DD/MM HH:MM".
 */
export function parseTimeInput(input, nowMs = Date.now()) {
  if (input === null || input === undefined || input === '' || String(input).trim().toLowerCase() === 'auto') {
    return null;
  }
  if (typeof input === 'number' && Number.isFinite(input)) {
    return Math.round(input);
  }
  const str = String(input).trim();
  const lower = str.toLowerCase();
  if (lower === 'now' || lower === 'agora') {
    return nowMs;
  }

  // Relative offset: +30m, +2h, +45s
  const relMatch = lower.match(/^\+(\d+(?:\.\d+)?)(s|m|min|h|hr|d)$/);
  if (relMatch) {
    const val = parseFloat(relMatch[1]);
    const unit = relMatch[2];
    const mult = unit === 's' ? 1000
      : (unit === 'm' || unit === 'min') ? 60000
        : (unit === 'h' || unit === 'hr') ? 3600000
          : 86400000;
    return Math.round(nowMs + val * mult);
  }

  // Brazilian local format: "DD/MM HH:MM" or "DD/MM/YYYY HH:MM"
  const brMatch = str.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\s+(\d{1,2}):(\d{2})$/);
  if (brMatch) {
    const ref = new Date(nowMs);
    const day = Number(brMatch[1]);
    const month = Number(brMatch[2]) - 1;
    const year = brMatch[3] ? Number(brMatch[3]) : ref.getFullYear();
    const hour = Number(brMatch[4]);
    const minute = Number(brMatch[5]);
    const dt = new Date(year, month, day, hour, minute, 0, 0);
    // If year omitted and date is >180 days in the past, assume next year
    if (!brMatch[3] && dt.getTime() < nowMs - 180 * 86400000) {
      dt.setFullYear(year + 1);
    }
    return dt.getTime();
  }

  // Pure HH:MM today (or tomorrow if already passed by >5m)
  const hmMatch = str.match(/^(\d{1,2}):(\d{2})$/);
  if (hmMatch) {
    const dt = new Date(nowMs);
    dt.setHours(Number(hmMatch[1]), Number(hmMatch[2]), 0, 0);
    if (dt.getTime() < nowMs - 5 * 60000) {
      dt.setDate(dt.getDate() + 1);
    }
    return dt.getTime();
  }

  const parsed = Date.parse(str);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  throw new Error(`Invalid time format: "${str}". Use "auto", "now", "+30m", "DD/MM HH:MM", or ISO-8601.`);
}

export function formatLocalShort(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function getResourceCapacity(resource, caps) {
  if (resource.startsWith('gpu:')) return 1;
  if (resource === 'ram') return caps.ramReservableMb;
  if (resource === 'cpu') return caps.cpuCores;
  if (resource === 'net') return caps.netCapacityPct || 100;
  if (resource === 'disk') return caps.diskCapacityPct || 100;
  return 1; // port:<n>, custom:<name>
}

export function buildUserPresetRequests(preset, caps) {
  const lower = String(preset || 'gaming').trim().toLowerCase();
  const userReq = { resource: USER_RESOURCE, kind: 'user', amount: 1, capacity: 1, unit: 'slot' };
  const allGpus = (caps.gpuIds || ['gpu:0']).map((id) => ({
    resource: id,
    kind: 'gpu',
    amount: 1,
    capacity: 1,
    unit: 'gpu',
  }));

  if (lower === 'exclusive' || lower === 'exclusivo') {
    return [
      userReq,
      ...allGpus,
      { resource: 'cpu', kind: 'cpu', amount: caps.cpuCores, capacity: caps.cpuCores, unit: 'cores' },
      { resource: 'ram', kind: 'ram', amount: caps.ramReservableMb, capacity: caps.ramReservableMb, unit: 'MB' },
      { resource: 'net', kind: 'net', amount: 100, capacity: 100, unit: 'pct' },
    ];
  }

  // Default "gaming" preset: all GPUs + 75% CPU + 50% reservable RAM + 80% Network
  return [
    userReq,
    ...allGpus,
    { resource: 'cpu', kind: 'cpu', amount: Math.max(1, Math.round(caps.cpuCores * 0.75)), capacity: caps.cpuCores, unit: 'cores' },
    { resource: 'ram', kind: 'ram', amount: Math.max(512, Math.round(caps.ramReservableMb * 0.5)), capacity: caps.ramReservableMb, unit: 'MB' },
    { resource: 'net', kind: 'net', amount: 80, capacity: 100, unit: 'pct' },
  ];
}

/**
 * Parse a list of resource specs into normalized capacity requests.
 * Returns `{ fixed: ResourceReq[], hasElasticGpu: boolean }`.
 */
export function parseResourceSpecs(specs, caps) {
  const rawList = Array.isArray(specs)
    ? specs
    : typeof specs === 'string'
      ? specs.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean)
      : [];

  const fixedMap = new Map();
  let hasElasticGpu = false;

  const addFixed = (req) => {
    const existing = fixedMap.get(req.resource);
    if (!existing) {
      fixedMap.set(req.resource, { ...req });
    } else if (req.kind === 'gpu' || req.kind === 'mutex') {
      existing.amount = 1;
    } else {
      existing.amount = Math.min(req.capacity, existing.amount + req.amount);
    }
  };

  for (const item of rawList) {
    if (!item) continue;
    if (typeof item === 'object' && item.resource) {
      const r = String(item.resource).toLowerCase();
      const cap = getResourceCapacity(r, caps);
      addFixed({
        resource: r,
        kind: item.kind || inferKind(r),
        amount: Math.min(cap, Math.max(1, Number(item.amount) || 1)),
        capacity: cap,
        unit: item.unit || inferUnit(r),
      });
      continue;
    }

    const token = String(item).trim().toLowerCase();
    if (token === 'gpu:auto' || token === 'gpu:1_or_2' || token === 'gpu:any') {
      hasElasticGpu = true;
      continue;
    }
    if (token === USER_RESOURCE || token === 'user:attention') {
      addFixed({ resource: USER_RESOURCE, kind: 'user', amount: 1, capacity: 1, unit: 'slot' });
      continue;
    }
    if (token === 'gpu:all') {
      for (const gid of caps.gpuIds) {
        addFixed({ resource: gid, kind: 'gpu', amount: 1, capacity: 1, unit: 'gpu' });
      }
      continue;
    }
    if (/^gpu:\d+$/.test(token)) {
      addFixed({ resource: token, kind: 'gpu', amount: 1, capacity: 1, unit: 'gpu' });
      continue;
    }
    if (token.startsWith('ram:')) {
      const raw = token.slice(4);
      const gbMatch = raw.match(/^(\d+(?:\.\d+)?)gb?$/);
      const mbMatch = raw.match(/^(\d+(?:\.\d+)?)(?:mb?)?$/);
      const mb = gbMatch ? Math.round(parseFloat(gbMatch[1]) * 1024)
        : mbMatch ? Math.round(parseFloat(mbMatch[1]))
          : 2048;
      if (mb > caps.ramReservableMb) {
        throw new Error(`RAM_EXCEEDS_MACHINE: Requested ${mb} MB exceeds reservable machine RAM (${caps.ramReservableMb} MB).`);
      }
      addFixed({ resource: 'ram', kind: 'ram', amount: Math.max(128, mb), capacity: caps.ramReservableMb, unit: 'MB' });
      continue;
    }
    if (token.startsWith('cpu:')) {
      const raw = token.slice(4);
      const cores = raw === 'heavy' || raw === 'all'
        ? Math.max(1, Math.round(caps.cpuCores * (raw === 'all' ? 1 : 0.75)))
        : Math.max(1, Math.round(Number(raw) || 1));
      if (cores > caps.cpuCores) {
        throw new Error(`CPU_EXCEEDS_MACHINE: Requested ${cores} cores exceeds logical cores (${caps.cpuCores}).`);
      }
      addFixed({ resource: 'cpu', kind: 'cpu', amount: cores, capacity: caps.cpuCores, unit: 'cores' });
      continue;
    }
    if (token.startsWith('net:')) {
      const raw = token.slice(4);
      const pct = raw === 'heavy' ? 80 : raw === 'all' ? 100 : Math.min(100, Math.max(1, Number(raw) || 50));
      addFixed({ resource: 'net', kind: 'net', amount: pct, capacity: 100, unit: 'pct' });
      continue;
    }
    if (token.startsWith('disk:')) {
      const raw = token.slice(5);
      const pct = raw === 'heavy' ? 80 : raw === 'all' ? 100 : Math.min(100, Math.max(1, Number(raw) || 50));
      addFixed({ resource: 'disk', kind: 'disk', amount: pct, capacity: 100, unit: 'pct' });
      continue;
    }
    // Generic exclusive mutex (port:5432, custom:foo)
    addFixed({ resource: token, kind: 'mutex', amount: 1, capacity: 1, unit: 'lock' });
  }

  return { fixed: [...fixedMap.values()], hasElasticGpu };
}

function inferKind(resource) {
  if (resource.startsWith('gpu:')) return 'gpu';
  if (resource === 'ram') return 'ram';
  if (resource === 'cpu') return 'cpu';
  if (resource === 'net') return 'net';
  if (resource === 'disk') return 'disk';
  if (resource === USER_RESOURCE) return 'user';
  return 'mutex';
}

function inferUnit(resource) {
  if (resource.startsWith('gpu:')) return 'gpu';
  if (resource === 'ram') return 'MB';
  if (resource === 'cpu') return 'cores';
  if (resource === 'net' || resource === 'disk') return 'pct';
  if (resource === USER_RESOURCE) return 'slot';
  return 'lock';
}

/**
 * Elastic `1_or_2` GPU decision rule:
 * - If machine has >=2 GPUs and NO competing session has GPU demand (`1`/`2`/`1_or_2`), pick 2 GPUs.
 * - If competing demand exists, prefer 1 GPU unless single-GPU duration would exceed 3 hours (180 min).
 */
export function resolveElasticGpuCount({
  gpuReq = '1_or_2',
  singleGpuEstMin = 0,
  callerSessionId,
  callerRepoKey,
  profiles = [],
  activeReservations = [],
  machineGpuCount = 2,
}) {
  if (gpuReq === '0') return 0;
  if (gpuReq === '1' || machineGpuCount < 2) return 1;
  if (gpuReq === '2') return Math.min(2, machineGpuCount);

  const hasCompetingProfile = profiles.some(
    (p) => p.session_id !== callerSessionId
      && p.repo_key !== callerRepoKey
      && ['1', '2', '1_or_2'].includes(p.gpu_req),
  );
  const hasCompetingReservation = activeReservations.some(
    (r) => (r.status === 'scheduled' || r.status === 'in_use')
      && r.session_id !== callerSessionId
      && r.repo_key !== callerRepoKey
      && parseReservationResources(r).some((x) => x.kind === 'gpu'),
  );

  if (!hasCompetingProfile && !hasCompetingReservation) {
    return Math.min(2, machineGpuCount);
  }
  if (Number(singleGpuEstMin) > THREE_HOURS_MIN) {
    return Math.min(2, machineGpuCount);
  }
  return 1;
}

export function parseReservationResources(reservation) {
  if (!reservation) return [];
  if (Array.isArray(reservation.resources)) return reservation.resources;
  try {
    const arr = JSON.parse(reservation.resources_json || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function formatResourcesShort(resources) {
  return (resources || []).map((r) => {
    if (r.kind === 'gpu') {
      const idx = Number(r.resource.split(':')[1]);
      return Number.isFinite(idx) ? `GPU ${idx + 1}` : r.resource;
    }
    if (r.kind === 'ram') return `RAM ${Math.round(r.amount / 1024 * 10) / 10}GB`;
    if (r.kind === 'cpu') return `CPU ${r.amount}c`;
    if (r.kind === 'net') return `Rede ${r.amount}%`;
    if (r.kind === 'disk') return `Disco ${r.amount}%`;
    if (r.kind === 'user' || r.resource === USER_RESOURCE) return 'USUÁRIO';
    return r.resource;
  }).join(', ');
}

export function buildCudaEnvHint(resources) {
  const gpuIndices = (resources || [])
    .filter((r) => r.kind === 'gpu')
    .map((r) => r.resource.split(':')[1])
    .filter((s) => /^\d+$/.test(s));
  if (gpuIndices.length === 0) return '';
  return `CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=${gpuIndices.join(',')}`;
}

/**
 * Exact elementary-interval capacity check across `[startAt, endAt)`.
 */
export function checkWindowCapacity({ requests, startAt, endAt, existingReservations, caps, ignoreId = null }) {
  const overlapping = existingReservations.filter(
    (r) => r.id !== ignoreId
      && ACTIVE_RESERVATION_STATUSES.includes(r.status)
      && r.start_at < endAt
      && r.end_at > startAt,
  );
  if (overlapping.length === 0) {
    return { ok: true, conflicts: [] };
  }

  const pointsSet = new Set([startAt, endAt]);
  for (const r of overlapping) {
    if (r.start_at > startAt && r.start_at < endAt) pointsSet.add(r.start_at);
    if (r.end_at > startAt && r.end_at < endAt) pointsSet.add(r.end_at);
  }
  const points = [...pointsSet].sort((a, b) => a - b);
  const conflicts = [];

  for (let i = 0; i < points.length - 1; i++) {
    const segStart = points[i];
    const segEnd = points[i + 1];
    if (segEnd <= segStart) continue;

    for (const req of requests) {
      const cap = req.capacity || getResourceCapacity(req.resource, caps);
      const used = overlapping
        .filter((r) => r.start_at <= segStart && r.end_at >= segEnd)
        .reduce((sum, r) => {
          const hit = parseReservationResources(r).find((x) => x.resource === req.resource);
          return sum + (hit ? Number(hit.amount) || 0 : 0);
        }, 0);

      if (used + req.amount > cap) {
        const holders = overlapping
          .filter((r) => r.start_at <= segStart && r.end_at >= segEnd && parseReservationResources(r).some((x) => x.resource === req.resource))
          .map((r) => r.id);
        conflicts.push({
          resource: req.resource,
          used,
          requested: req.amount,
          capacity: cap,
          from: segStart,
          to: segEnd,
          holders,
        });
      }
    }
  }

  return { ok: conflicts.length === 0, conflicts };
}

/**
 * First-fit gap-packing solver: finds earliest `[s, s + durationMs)` >= `earliestStartMs`
 * that fits without displacing any existing reservation.
 */
export function findEarliestSlot({ requests, earliestStartMs, durationMs, existingReservations, caps, ignoreId = null }) {
  const candidates = new Set([earliestStartMs]);
  for (const r of existingReservations) {
    if (r.id === ignoreId || !ACTIVE_RESERVATION_STATUSES.includes(r.status)) continue;
    if (r.end_at >= earliestStartMs) {
      candidates.add(r.end_at);
    }
  }
  const sorted = [...candidates].sort((a, b) => a - b);
  for (const startAt of sorted) {
    const endAt = startAt + durationMs;
    const check = checkWindowCapacity({ requests, startAt, endAt, existingReservations, caps, ignoreId });
    if (check.ok) {
      return { startAt, endAt };
    }
  }
  // Fallback strictly after maximum existing end
  const maxEnd = existingReservations.reduce((m, r) => Math.max(m, r.end_at), earliestStartMs);
  return { startAt: maxEnd, endAt: maxEnd + durationMs };
}

/**
 * When selecting 1 GPU among multiple physical GPUs, pick whichever GPU fits earliest!
 */
export function pickEarliestGpuCombination({ count, fixedRequests, earliestStartMs, durationMs, existingReservations, caps }) {
  const fixedGpuSet = new Set(fixedRequests.filter((r) => r.kind === 'gpu').map((r) => r.resource));
  const freeGpuIds = caps.gpuIds.filter((id) => !fixedGpuSet.has(id));
  if (count <= 0 || freeGpuIds.length === 0) {
    const slot = findEarliestSlot({ requests: fixedRequests, earliestStartMs, durationMs, existingReservations, caps });
    return { requests: fixedRequests, ...slot };
  }

  const combos = [];
  if (count === 1) {
    for (const id of freeGpuIds) combos.push([id]);
  } else if (count >= freeGpuIds.length) {
    combos.push([...freeGpuIds]);
  } else {
    // Choose combinations of size `count`
    const generate = (startIdx, current) => {
      if (current.length === count) {
        combos.push([...current]);
        return;
      }
      for (let i = startIdx; i < freeGpuIds.length; i++) {
        current.push(freeGpuIds[i]);
        generate(i + 1, current);
        current.pop();
      }
    };
    generate(0, []);
  }

  let best = null;
  for (const combo of combos) {
    const candidateReqs = [
      ...fixedRequests,
      ...combo.map((id) => ({ resource: id, kind: 'gpu', amount: 1, capacity: 1, unit: 'gpu' })),
    ];
    const slot = findEarliestSlot({ requests: candidateReqs, earliestStartMs, durationMs, existingReservations, caps });
    if (!best || slot.startAt < best.startAt) {
      best = { requests: candidateReqs, ...slot };
    }
  }
  return best;
}

/**
 * Compute ripple cascade adjustments when an anchor reservation is extended or
 * a User Priority reservation is placed on top of scheduled agent turns.
 * Preserves order & duration of downstream reservations; leaves unaffected turns intact.
 */
export function computeCascadeShifts({ anchor, allReservations, caps }) {
  // Attention slots (AI-requested time of the user) only move when the user's own
  // priority reservation is the anchor; agent cascades treat them as fixed.
  const userAnchor = anchor.owner_type === 'user';
  const isAttention = (r) => r.owner_type !== 'user' && reservationHoldsUser(r);
  const movable = (r) => (isAttention(r)
    ? userAnchor && ACTIVE_RESERVATION_STATUSES.includes(r.status)
    : r.status === 'scheduled' && r.owner_type !== 'user');
  const others = allReservations.filter((r) => r.id !== anchor.id);
  const fixed = [...others.filter((r) => !movable(r)), anchor];
  const downstream = others
    .filter(movable)
    .sort((a, b) => a.start_at - b.start_at || a.created_at - b.created_at);

  const placed = [...fixed];
  const shifted = [];

  for (const r of downstream) {
    const reqs = parseReservationResources(r);
    const check = checkWindowCapacity({
      requests: reqs,
      startAt: r.start_at,
      endAt: r.end_at,
      existingReservations: placed,
      caps,
      ignoreId: r.id,
    });
    if (check.ok) {
      placed.push(r);
    } else {
      const slot = findEarliestSlot({
        requests: reqs,
        earliestStartMs: r.start_at,
        durationMs: r.duration_ms || Math.max(60000, r.end_at - r.start_at),
        existingReservations: placed,
        caps,
        ignoreId: r.id,
      });
      const updated = { ...r, start_at: slot.startAt, end_at: slot.endAt };
      placed.push(updated);
      shifted.push({
        reservation: updated,
        oldStart: r.start_at,
        oldEnd: r.end_at,
        newStart: slot.startAt,
        newEnd: slot.endAt,
      });
    }
  }

  return shifted;
}

/**
 * Export the current global schedule and team profiles in Markdown format.
 */
export function exportScheduleMarkdown({ reservations = [], profiles = [], hardware = null }) {
  const lines = [
    '# Agenda Global de Recursos da Máquina (Nexus Bridge)',
    '',
    '## Requisitos por Sessão / Time',
    '| Time | Sessão | GPU Req | RAM (MB) | CPU (cores) | Rede (%) |',
    '|---|---|---|---|---|---|',
  ];

  if (profiles.length === 0) {
    lines.push('| - | - | - | - | - | - |');
  } else {
    for (const p of profiles) {
      lines.push(`| ${p.team_name} | \`${p.session_id}\` | ${p.gpu_req} | ${p.ram_mb || 0} | ${p.cpu_cores || 0} | ${p.net_pct || 0} |`);
    }
  }

  lines.push(
    '',
    '## Reservas',
    '| ID | Recursos | Início | Fim | Dono | Time / Sessão | Estado | Para quê |',
    '|---|---|---|---|---|---|---|---|',
  );

  const active = reservations.filter((r) => r.status === 'in_use' || r.status === 'scheduled');
  if (active.length === 0) {
    lines.push('| - | - | - | - | - | - | livre | - |');
  } else {
    for (const r of active) {
      const owner = r.owner_type === 'user' ? 'USUÁRIO' : 'agente';
      const resLabel = formatResourcesShort(parseReservationResources(r));
      lines.push(
        `| \`${r.id}\` | ${resLabel} | ${formatLocalShort(r.start_at)} | ${formatLocalShort(r.end_at)} | ${owner} | ${r.team_name} (\`${r.session_id}\`) | ${r.status} | ${r.reason || '-'} |`,
      );
    }
  }

  if (hardware?.gpus?.length) {
    lines.push('', '## Hardware Detectado');
    for (const g of hardware.gpus) {
      lines.push(`- **${g.label}**: ${g.name} — ${g.memoryUsedMb}/${g.memoryTotalMb} MiB (${g.utilizationPct}% util, ${g.temperatureC}°C)${g.simulated ? ' [simulado]' : ''}`);
    }
    lines.push(`- **RAM**: ${hardware.ram.usedMb}/${hardware.ram.totalMb} MiB (reservável: ${hardware.ram.reservableMb} MiB)`);
    lines.push(`- **CPU**: ${hardware.cpu.logicalCores} núcleos lógicos (${hardware.cpu.utilizationPct}%)`);
  }

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// User availability (daily window, quiet hours, minimum lead time)
// ---------------------------------------------------------------------------

export function reservationHoldsUser(reservation) {
  return parseReservationResources(reservation).some((r) => r.resource === USER_RESOURCE);
}

/** Parse "HH:MM" into minutes of the day. Throws INVALID_CLOCK. */
export function parseClockHHMM(str) {
  const m = String(str ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
    throw new Error(`INVALID_CLOCK: "${str}" is not a valid HH:MM time.`);
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

function windowLengthMin(window) {
  const from = parseClockHHMM(window.from);
  const to = parseClockHHMM(window.to);
  return from === to ? 1440 : (to - from + 1440) % 1440;
}

function minutesOfDay(ms) {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60000;
}

function localDayAt(ms, dayOffset, minutes) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, Math.floor(minutes / 60), minutes % 60).getTime();
}

/** True when `ms` falls inside the daily window (wraps midnight when from > to; from === to = all day). */
export function isWithinDailyWindow(ms, window) {
  const from = parseClockHHMM(window.from);
  const to = parseClockHHMM(window.to);
  if (from === to) return true;
  const m = minutesOfDay(ms);
  return from < to ? (m >= from && m < to) : (m >= from || m < to);
}

/** Occurrences [start, end) of a daily window that may touch [rangeStart, rangeEnd). */
function windowOccurrences(window, rangeStart, rangeEnd) {
  const from = parseClockHHMM(window.from);
  const len = windowLengthMin(window) * 60000;
  const out = [];
  const days = Math.ceil((rangeEnd - rangeStart) / 86400000) + 2;
  for (let i = -1; i <= days; i++) {
    const start = localDayAt(rangeStart, i, from);
    out.push([start, start + len]);
  }
  return out;
}

function fitsInsideWindow(startAt, endAt, window) {
  if (windowLengthMin(window) === 1440) return true;
  return windowOccurrences(window, startAt, endAt).some(([s, e]) => startAt >= s && endAt <= e);
}

function overlapsWindow(startAt, endAt, window) {
  return windowOccurrences(window, startAt, endAt).some(([s, e]) => s < endAt && e > startAt);
}

/**
 * Earliest slot for an AI request on the user's time: fully inside `availability`,
 * outside enabled `quietHours`, starting >= now + minLeadMin, and free on the `user` resource.
 */
export function findEarliestUserSlot({
  earliestStartMs,
  durationMs,
  existingReservations = [],
  availability,
  quietHours = null,
  minLeadMin = 0,
  nowMs = Date.now(),
  ignoreId = null,
}) {
  if (durationMs > windowLengthMin(availability) * 60000) {
    const err = new Error(`USER_WINDOW_TOO_SHORT: ${Math.round(durationMs / 60000)} min does not fit in the daily availability window ${availability.from}-${availability.to}.`);
    err.code = 'USER_WINDOW_TOO_SHORT';
    throw err;
  }
  const requested = Number.isFinite(earliestStartMs) ? earliestStartMs : nowMs;
  const floor = Math.max(requested, nowMs + Math.max(0, Number(minLeadMin) || 0) * 60000);
  const horizon = floor + USER_SLOT_SEARCH_DAYS * 86400000;
  const quietOn = Boolean(quietHours && quietHours.enabled);
  const userReq = [{ resource: USER_RESOURCE, kind: 'user', amount: 1, capacity: 1, unit: 'slot' }];

  const candidates = new Set([floor]);
  for (const r of existingReservations) {
    if (r.id === ignoreId || !ACTIVE_RESERVATION_STATUSES.includes(r.status) || !reservationHoldsUser(r)) continue;
    if (r.end_at > floor) candidates.add(r.end_at);
  }
  for (const [s] of windowOccurrences(availability, floor, horizon)) {
    if (s > floor) candidates.add(s);
  }
  if (quietOn) {
    for (const [, e] of windowOccurrences(quietHours, floor, horizon)) {
      if (e > floor) candidates.add(e);
    }
  }

  for (const startAt of [...candidates].sort((a, b) => a - b)) {
    if (startAt > horizon) break;
    const endAt = startAt + durationMs;
    if (!fitsInsideWindow(startAt, endAt, availability)) continue;
    if (quietOn && overlapsWindow(startAt, endAt, quietHours)) continue;
    const check = checkWindowCapacity({ requests: userReq, startAt, endAt, existingReservations, caps: {}, ignoreId });
    if (check.ok) return { startAt, endAt, adjusted: startAt !== requested };
  }
  const err = new Error(`USER_NO_SLOT: no free slot on the user's time in the next ${USER_SLOT_SEARCH_DAYS} days.`);
  err.code = 'USER_NO_SLOT';
  throw err;
}
