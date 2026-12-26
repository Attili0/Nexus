/**
 * User center: AIs request the user's time, ask questions and make requests;
 * the user confirms, denies, reschedules or answers. Answers travel back as
 * regular bridge messages (`reply_to` = origin message id).
 *
 * Every function receives a BridgeStore instance (no import of store.mjs here,
 * so store.mjs can import this module without a cycle).
 */
import { generateId } from './protocol.mjs';
import {
  AGENT_PRIORITY_LEVEL,
  checkWindowCapacity,
  findEarliestUserSlot,
  formatLocalShort,
  isWithinDailyWindow,
  parseTimeInput,
  reservationHoldsUser,
  START_REMINDER_LEAD_MS,
  USER_RESOURCE,
} from './resources.mjs';

export const USER_SESSION_ID = 'user-owner';
const OPEN_STATUSES = ['pending', 'confirmed'];
const USER_REQ = Object.freeze({ resource: USER_RESOURCE, kind: 'user', amount: 1, capacity: 1, unit: 'slot' });

function fail(code, detail) {
  const err = new Error(`${code}: ${detail}`);
  err.code = code;
  return err;
}

function requireSession(store, sessionId) {
  const session = sessionId ? store.getSession(sessionId) : null;
  if (!session) throw fail('UNKNOWN_SESSION', `session "${sessionId}" is not registered.`);
  return session;
}

function teamOf(session) {
  if (session.team_name) return session.team_name;
  const m = String(session.repo_key || '').match(/^(.+)-[0-9a-f]{12}$/);
  return m ? m[1] : session.repo_key;
}

function windowLabel(res) {
  return `${formatLocalShort(res.start_at)}-${formatLocalShort(res.end_at)}`;
}

function sendToAgent(store, notification, { type, priority = 'high', summary, action = '', body = '', replyTo = null }) {
  const target = notification.from_session ? store.getSession(notification.from_session) : null;
  if (!target) return null;
  try {
    return store.sendMessage({
      repoPath: target.repo_root,
      fromSessionId: USER_SESSION_ID,
      fromEngine: 'cli',
      to: target.id,
      scope: 'cross-team',
      type,
      priority,
      summary,
      action,
      body,
      replyTo,
    });
  } catch {
    return null;
  }
}

function createOrigin(store, session, { kind, summary, action, refs, body, priority, nowMs }) {
  const msg = store.insertUserBoundMessage({
    fromSession: session.id,
    fromTeam: teamOf(session),
    repoKey: session.repo_key,
    repoRoot: session.repo_root,
    type: 'USER_REQUEST',
    priority,
    summary,
    action,
    refs,
    body,
    nowMs,
  });
  return {
    msg,
    notificationFields: {
      kind,
      from_session: session.id,
      from_team: teamOf(session),
      repo_key: session.repo_key,
      priority: msg.priority,
      summary: msg.summary,
      action: msg.action || null,
      refs: msg.refs,
      body_inline: msg.body_inline || null,
      artifact_path: msg.artifact_path || null,
      origin_msg_id: msg.id,
      created_at: nowMs,
    },
  };
}

/**
 * AI asks for a block of the user's time. Starts as `pending_user` until the user decides.
 */
export function requestUserReservation(store, {
  sessionId,
  summary,
  action = '',
  refs = [],
  body = '',
  durationMin,
  startAt = 'auto',
  priority = 'normal',
  nowMs = Date.now(),
}) {
  const session = requireSession(store, sessionId);
  if (!String(summary || '').trim()) throw fail('EMPTY_SUMMARY', 'summary is required.');
  const minutes = Number(durationMin);
  if (!Number.isFinite(minutes) || minutes <= 0) throw fail('INVALID_DURATION', 'duration_min must be > 0.');
  const durationMs = Math.round(minutes * 60000);

  store.advanceUserReservations(nowMs);
  const settings = store.getUserSettings();
  const requested = parseTimeInput(startAt, nowMs);
  const slot = findEarliestUserSlot({
    earliestStartMs: requested ?? nowMs,
    durationMs,
    existingReservations: store.listReservations({ activeOnly: true }),
    availability: settings.availability,
    quietHours: settings.quiet_hours,
    minLeadMin: settings.min_lead_min,
    nowMs,
  });

  const resId = generateId('ur');
  store.db.prepare(`
    INSERT INTO resource_reservations (
      id, owner_type, priority_level, session_id, repo_key, repo_root, team_name,
      resources_json, status, start_at, end_at, duration_ms, reason, env_hint,
      challenged_at, notified_start_soon, notified_end_soon, created_at, updated_at
    ) VALUES (?, 'agent', ?, ?, ?, ?, ?, ?, 'pending_user', ?, ?, ?, ?, '', NULL, 0, 0, ?, ?)
  `).run(
    resId, AGENT_PRIORITY_LEVEL, session.id, session.repo_key, session.repo_root, teamOf(session),
    JSON.stringify([USER_REQ]), slot.startAt, slot.endAt, durationMs, String(summary).trim(), nowMs, nowMs,
  );

  const origin = createOrigin(store, session, { kind: 'reservation_request', summary, action, refs, body, priority, nowMs });
  const notification = store.insertNotification({ ...origin.notificationFields, reservation_id: resId });
  return {
    reservation: store.getReservation(resId),
    notification,
    origin_msg_id: origin.msg.id,
    adjusted: requested !== null && slot.adjusted,
  };
}

/**
 * AI asks a question (`kind: 'question'`) or makes a request (`kind: 'request'`) without a time slot.
 */
export function askUser(store, {
  sessionId,
  kind = 'question',
  summary,
  action = '',
  refs = [],
  body = '',
  priority = 'normal',
  nowMs = Date.now(),
}) {
  const session = requireSession(store, sessionId);
  if (kind !== 'question' && kind !== 'request') throw fail('INVALID_KIND', 'kind must be "question" or "request".');
  if (!String(summary || '').trim()) throw fail('EMPTY_SUMMARY', 'summary is required.');
  const origin = createOrigin(store, session, { kind, summary, action, refs, body, priority, nowMs });
  const notification = store.insertNotification(origin.notificationFields);
  return { notification, origin_msg_id: origin.msg.id };
}

function requireNotification(store, id) {
  const n = store.getNotification(id);
  if (!n) throw fail('NOT_FOUND', `notification "${id}" not found.`);
  return n;
}

function requireOpen(n) {
  if (!OPEN_STATUSES.includes(n.status)) {
    throw fail('NOTIFICATION_CLOSED', `notification #${n.id} is already ${n.status}.`);
  }
}

function setReservation(store, resId, fields, nowMs) {
  const cols = Object.keys(fields);
  store.db.prepare(`UPDATE resource_reservations SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...cols.map((c) => fields[c]), nowMs, resId);
  return store.getReservation(resId);
}

function completeReservationIfActive(store, res, nowMs) {
  if (res && ['pending_user', 'scheduled', 'in_use'].includes(res.status)) {
    return setReservation(store, res.id, { status: 'completed' }, nowMs);
  }
  return res;
}

/**
 * The user acts on a notification from the dashboard or CLI.
 * action: confirm | deny | reschedule | cancel | answer | done | dismiss
 */
export function respondToNotification(store, { id, action, text = '', startAt = null, durationMin = null, nowMs = Date.now() }) {
  store.advanceUserReservations(nowMs);
  const n = requireNotification(store, id);
  requireOpen(n);
  let res = n.reservation_id ? store.getReservation(n.reservation_id) : null;
  const note = String(text || '').trim();
  const messages = [];
  const isReservation = n.kind === 'reservation_request';
  const invalid = () => fail('INVALID_ACTION', `"${action}" is not valid for ${n.kind} #${n.id} (${n.status}).`);
  let nextStatus = n.status;

  switch (action) {
    case 'confirm': {
      if (!isReservation || n.status !== 'pending' || res?.status !== 'pending_user') throw invalid();
      res = setReservation(store, res.id, { status: 'scheduled' }, nowMs);
      nextStatus = 'confirmed';
      messages.push(sendToAgent(store, n, {
        type: 'USER_CONFIRMED',
        summary: `Usuário confirmou #${res.id}: ${windowLabel(res)}`,
        action: 'Prepare o material; o usuário trabalhará no horário confirmado.',
      }));
      break;
    }
    case 'deny': {
      if (!isReservation || n.status !== 'pending' || !res) throw invalid();
      res = setReservation(store, res.id, { status: 'denied' }, nowMs);
      nextStatus = 'denied';
      messages.push(sendToAgent(store, n, {
        type: 'USER_DENIED',
        summary: `Usuário negou #${res.id}${note ? `: ${note}` : ''}`,
        action: 'Não conte com este horário; replaneje ou pergunte outra coisa.',
      }));
      break;
    }
    case 'reschedule': {
      if (!isReservation || !res || !['pending_user', 'scheduled', 'in_use'].includes(res.status)) throw invalid();
      const newStart = parseTimeInput(startAt, nowMs);
      if (newStart === null) throw fail('INVALID_TIME', 'start_at is required to reschedule.');
      const durationMs = durationMin ? Math.round(Number(durationMin) * 60000) : res.duration_ms;
      if (!Number.isFinite(durationMs) || durationMs <= 0) throw fail('INVALID_DURATION', 'duration_min must be > 0.');
      if (newStart + durationMs <= nowMs) throw fail('INVALID_TIME', 'that time has already ended; check the date.');
      const check = checkWindowCapacity({
        requests: [USER_REQ],
        startAt: newStart,
        endAt: newStart + durationMs,
        existingReservations: store.listReservations({ activeOnly: true }),
        caps: {},
        ignoreId: res.id,
      });
      if (!check.ok) {
        throw fail('USER_SLOT_CONFLICT', `you already have ${check.conflicts.flatMap((c) => c.holders).join(', ')} in that window.`);
      }
      res = setReservation(store, res.id, {
        status: 'scheduled',
        start_at: newStart,
        end_at: newStart + durationMs,
        duration_ms: durationMs,
        notified_start_soon: 0,
        notified_end_soon: 0,
      }, nowMs);
      nextStatus = 'confirmed';
      messages.push(sendToAgent(store, n, {
        type: 'USER_RESCHEDULED',
        summary: `Usuário remarcou #${res.id} para ${windowLabel(res)}${note ? ` (${note})` : ''}`,
        action: 'Se o novo horário não servir, cancele com bridge_user({ op: "cancel" }).',
      }));
      break;
    }
    case 'cancel': {
      if (!isReservation || !res || !['pending_user', 'scheduled', 'in_use'].includes(res.status)) throw invalid();
      res = setReservation(store, res.id, { status: 'cancelled' }, nowMs);
      nextStatus = 'dismissed';
      messages.push(sendToAgent(store, n, {
        type: 'USER_DENIED',
        summary: `Reserva #${res.id} cancelada pelo usuário${note ? `: ${note}` : ''}`,
      }));
      break;
    }
    case 'answer':
    case 'done': {
      const allowed = n.kind === 'question' || n.kind === 'request' || (isReservation && n.status === 'confirmed');
      if (!allowed) throw invalid();
      nextStatus = action === 'answer' ? 'answered' : 'done';
      const label = action === 'answer' ? 'Resposta do usuário' : 'Usuário concluiu';
      const fullSummary = `${label}: ${note || n.summary}`;
      const msg = sendToAgent(store, n, {
        type: 'ANSWER',
        priority: 'high',
        summary: fullSummary.slice(0, 320),
        // never lose the user's words: anything the summary cuts goes whole in the body
        body: fullSummary.length > 320 ? note : '',
        replyTo: n.origin_msg_id,
      });
      messages.push(msg);
      res = completeReservationIfActive(store, res, nowMs);
      store.updateNotification(n.id, { reply_msg_id: msg?.msg_id || null });
      break;
    }
    case 'dismiss': {
      if (n.kind !== 'alert' && n.kind !== 'reminder') throw invalid();
      nextStatus = 'dismissed';
      break;
    }
    default:
      throw fail('INVALID_ACTION', `unknown action "${action}".`);
  }

  const notification = store.updateNotification(n.id, {
    status: nextStatus,
    response_text: note || null,
    responded_at: nowMs,
    updated_at: nowMs,
  });
  return { notification, reservation: res, messages: messages.filter(Boolean) };
}

function requireOwner(n, sessionId) {
  if (n.from_session !== sessionId) throw fail('NOT_OWNER', `notification #${n.id} belongs to ${n.from_session}.`);
}

/** The AI marks an item resolved after the user answered in the tool's own chat. */
export function resolveNotification(store, { sessionId, notificationId, answerSummary = '', nowMs = Date.now() }) {
  const n = requireNotification(store, notificationId);
  requireOwner(n, sessionId);
  requireOpen(n);
  const res = n.reservation_id ? store.getReservation(n.reservation_id) : null;
  completeReservationIfActive(store, res, nowMs);
  return store.updateNotification(n.id, {
    status: n.kind === 'question' ? 'answered' : 'done',
    response_text: String(answerSummary || '').trim() || '(respondido no chat da ferramenta)',
    responded_at: nowMs,
    updated_at: nowMs,
  });
}

/** The AI withdraws something it asked for. */
export function cancelUserItem(store, { sessionId, notificationId, nowMs = Date.now() }) {
  const n = requireNotification(store, notificationId);
  requireOwner(n, sessionId);
  requireOpen(n);
  const res = n.reservation_id ? store.getReservation(n.reservation_id) : null;
  if (res && ['pending_user', 'scheduled', 'in_use'].includes(res.status)) {
    setReservation(store, res.id, { status: 'cancelled' }, nowMs);
  }
  return store.updateNotification(n.id, { status: 'dismissed', responded_at: nowMs, updated_at: nowMs });
}

/** Items (optionally of one session) with their reservation attached. */
export function listUserItems(store, { sessionId = null, status = 'all', limit = 100 } = {}) {
  return store.listNotifications({ status, sessionId, limit }).map((n) => ({
    ...n,
    reservation: n.reservation_id ? store.getReservation(n.reservation_id) : null,
  }));
}

function findReservationNotification(store, reservationId) {
  const row = store.db.prepare(
    "SELECT id FROM notifications WHERE reservation_id = ? AND kind = 'reservation_request' ORDER BY created_at DESC LIMIT 1",
  ).get(reservationId);
  return row ? store.getNotification(row.id) : null;
}

/**
 * A user-priority reservation pushed an attention slot: it needs the user's confirmation again.
 */
export function reopenUserReservationRequest(store, reservationId, nowMs = Date.now()) {
  store.db.prepare(
    "UPDATE resource_reservations SET status = 'pending_user', notified_start_soon = 0, notified_end_soon = 0, updated_at = ? WHERE id = ?",
  ).run(nowMs, reservationId);
  const n = findReservationNotification(store, reservationId);
  if (!n) return null;
  store.db.prepare(
    "UPDATE notifications SET status = 'pending', responded_at = NULL, response_text = NULL, os_notified_at = NULL, updated_at = ? WHERE id = ?",
  ).run(nowMs, n.id);
  return store.getNotification(n.id);
}

/**
 * Time-driven transitions of attention reservations (AI-requested slots on the user's time):
 * pending_user → expired at start; scheduled → in_use at start; in_use → completed at end
 * (USER_TIMEOUT, item stays answerable); user reminder 10 min before a confirmed start.
 */
export function advanceUserReservations(store, nowMs = Date.now()) {
  const changed = [];
  const notifications = [];
  const messages = [];
  const keep = (m) => { if (m) messages.push(m); };
  const rows = store.db.prepare(
    "SELECT * FROM resource_reservations WHERE owner_type = 'agent' AND status IN ('pending_user', 'scheduled', 'in_use') ORDER BY start_at ASC",
  ).all().filter(reservationHoldsUser);

  for (let r of rows) {
    const n = findReservationNotification(store, r.id);
    if (r.status === 'pending_user' && r.start_at <= nowMs) {
      setReservation(store, r.id, { status: 'expired' }, nowMs);
      changed.push({ id: r.id, from: 'pending_user', to: 'expired' });
      if (n && OPEN_STATUSES.includes(n.status)) {
        store.updateNotification(n.id, { status: 'expired', updated_at: nowMs });
        keep(sendToAgent(store, n, {
          type: 'USER_EXPIRED',
          summary: `Pedido #${r.id} expirou sem resposta do usuário`,
          action: 'Peça outro horário com bridge_user({ op: "reserve" }) se ainda precisar.',
        }));
      }
      continue;
    }
    if (r.status === 'scheduled' && r.start_at > nowMs && r.start_at - nowMs <= START_REMINDER_LEAD_MS && !r.notified_start_soon) {
      setReservation(store, r.id, { notified_start_soon: 1 }, nowMs);
      notifications.push(store.insertNotification({
        kind: 'reminder',
        from_session: r.session_id,
        from_team: r.team_name,
        repo_key: r.repo_key,
        priority: 'high',
        summary: `Em ${Math.max(1, Math.round((r.start_at - nowMs) / 60000))} min (${windowLabel(r)}): ${r.reason || 'compromisso com IA'}`,
        reservation_id: r.id,
        origin_msg_id: n?.origin_msg_id || null,
        created_at: nowMs,
      }));
    }
    if (r.status === 'scheduled' && r.start_at <= nowMs) {
      r = setReservation(store, r.id, { status: 'in_use' }, nowMs);
      changed.push({ id: r.id, from: 'scheduled', to: 'in_use' });
    }
    if (r.status === 'in_use' && r.end_at <= nowMs) {
      setReservation(store, r.id, { status: 'completed' }, nowMs);
      changed.push({ id: r.id, from: 'in_use', to: 'completed' });
      if (n) {
        keep(sendToAgent(store, n, {
          type: 'USER_TIMEOUT',
          summary: `Horário #${r.id} terminou sem resposta do usuário`,
          action: 'A resposta ainda pode chegar pela central; não bloqueie o trabalho esperando.',
        }));
      }
    }
  }
  // Reminders close once their reservation starts, ends or is called off.
  const reminders = store.db.prepare("SELECT id, reservation_id FROM notifications WHERE kind = 'reminder' AND status = 'pending'").all();
  for (const rem of reminders) {
    const r = rem.reservation_id ? store.getReservation(rem.reservation_id) : null;
    if (!r || r.status !== 'scheduled' || r.start_at <= nowMs) {
      store.updateNotification(rem.id, { status: 'dismissed', updated_at: nowMs });
    }
  }
  return { changed, notifications, messages };
}

/**
 * The user releases an attention slot from the reservation table: same effect as
 * "Cancelar" on its notification (AI informed, item closed). Returns null if the
 * reservation is not an open attention slot with an open notification.
 */
export function cancelAttentionReservation(store, reservationId, nowMs = Date.now()) {
  const res = store.getReservation(reservationId);
  if (!res || res.owner_type !== 'agent' || !reservationHoldsUser(res)) return null;
  const n = findReservationNotification(store, res.id);
  if (!n || !OPEN_STATUSES.includes(n.status) || !['pending_user', 'scheduled', 'in_use'].includes(res.status)) return null;
  return respondToNotification(store, { id: n.id, action: 'cancel', text: 'liberado na tabela de reservas', nowMs });
}

const PRIORITY_RANK = { low: 0, normal: 1, high: 2, urgent: 3 };

/** True when native notifications should stay silent right now. */
export function isQuietNow(settings, nowMs = Date.now()) {
  const q = settings?.quiet_hours;
  if (!q || !q.enabled) return false;
  try {
    return isWithinDailyWindow(nowMs, q);
  } catch {
    return false;
  }
}

function ruleMatches(rule, message) {
  if (!rule || rule.enabled === false) return false;
  const types = Array.isArray(rule.types) ? rule.types.map((t) => String(t).toUpperCase()) : [];
  if (types.length > 0 && !types.includes(String(message.type).toUpperCase())) return false;
  if (rule.min_priority && (PRIORITY_RANK[message.priority] ?? 1) < (PRIORITY_RANK[rule.min_priority] ?? 0)) return false;
  const teams = Array.isArray(rule.teams) ? rule.teams : [];
  if (teams.length > 0 && !teams.includes(message.from_team) && !teams.includes(message.to_team)) return false;
  const scopes = Array.isArray(rule.scopes) ? rule.scopes : [];
  if (scopes.length > 0 && !scopes.includes(message.scope)) return false;
  return true;
}

/**
 * Turn an AI-to-AI message into an informational `alert` when the user's rules ask for it.
 * Messages from the user or the scheduler never generate alerts.
 */
export function evaluateNotificationRules(store, message) {
  if (!message || !message.from_session) return null;
  const from = String(message.from_session);
  if (from.startsWith('user-') || from.startsWith('system-')) return null;
  const rules = store.getUserSettings().notification_rules || [];
  const matched = rules.filter((r) => ruleMatches(r, message));
  if (matched.length === 0) return null;
  const now = Number(message.created_at) || Date.now();
  return store.insertNotification({
    kind: 'alert',
    from_session: from,
    from_team: message.from_team || null,
    repo_key: message.repo_key || null,
    priority: message.priority || 'normal',
    summary: message.summary,
    action: message.action || null,
    refs: message.refs || [],
    origin_msg_id: message.msg_id || message.id || null,
    os_notified_at: matched.some((r) => r.os_notify !== false) ? undefined : now,
    created_at: now,
  });
}
