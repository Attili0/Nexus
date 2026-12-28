import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_PORT, getDaemonInfoPath, getDbPath, resolveRepoInfo, writeJsonAtomic } from './paths.mjs';
import { BridgeStore, GLOBAL_REPO_KEY } from './store.mjs';
import { HardwareMonitor } from './hardware.mjs';
import { renderDashboardHtml } from './dashboard.mjs';
import { createMcpHandler } from './mcp-server.mjs';
import {
  askUser,
  cancelAttentionReservation,
  cancelUserItem,
  isQuietNow,
  listUserItems,
  requestUserReservation,
  resolveNotification,
  respondToNotification,
} from './user-center.mjs';

const sharedMonitor = new HardwareMonitor();

export function readDaemonInfo() {
  try {
    const infoPath = getDaemonInfoPath();
    if (!fs.existsSync(infoPath)) return null;
    const raw = fs.readFileSync(infoPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.port || !parsed.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Aumente quando uma mudança exigir que o daemon em execução seja trocado. */
export const DAEMON_API = 2;

/** Daemon em execução de uma versão anterior, que não conhece as ações novas; ou null. */
export function outdatedDaemon() {
  const info = readDaemonInfo();
  return info && isProcessAlive(info.pid) && !(info.api >= DAEMON_API) ? info : null;
}

/** Encerra o daemon antigo; o próximo uso inicia o atual. Devolve se encerrou. */
export async function stopOutdatedDaemon() {
  const info = outdatedDaemon();
  if (!info) return false;
  try {
    const res = await fetch(`http://${info.host || '127.0.0.1'}:${info.port}/health`, { signal: AbortSignal.timeout(2000) });
    if ((await res.json()).pid !== info.pid) return false; // o número foi reaproveitado por outro programa
    process.kill(info.pid);
    return true;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Execute a unified RPC action against a `BridgeStore` and optionally emit broker events.
 */
export function executeBridgeAction(store, action, params = {}, emitEvent = null, monitor = sharedMonitor) {
  const notify = (eventType, payload) => {
    if (typeof emitEvent === 'function') emitEvent(eventType, payload);
  };

  switch (action) {
    case 'register_session': {
      const session = store.registerSession(params);
      notify('session', { repo_key: session.repo_key, session_id: session.id, engine: session.engine, team_name: session.team_name });
      return session;
    }

    case 'get_session': {
      return store.getSession(params.sessionId);
    }

    case 'get_latest_session': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return store.getLatestSessionForEngine(repo.repoKey, params.engine);
    }

    case 'list_sessions': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return store.listSessions(repo.repoKey, params.options);
    }

    case 'list_repos': {
      return store.listAllRepos();
    }

    case 'list_teams': {
      return store.listTeams();
    }

    case 'pair_sessions': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      const res = store.pairSessions(repo.repoKey, params.sessionId, params.targetIdentifier);
      notify('session', { repo_key: repo.repoKey, session_id: res.self.id, paired_with: res.paired.id });
      return res;
    }

    case 'send_message': {
      const res = store.sendMessage(params);
      const list = res.broadcast ? res.sent : [res];
      for (const m of list) {
        notify('message', m);
        if (m.reply_to) {
          notify(`reply:${m.reply_to}`, m);
        }
      }
      return res;
    }

    case 'consume_inbox': {
      const messages = store.consumePendingMessages(params.sessionId, {
        limit: params.limit || 20,
        repoRoot: params.repoRoot || null,
      });
      return { messages };
    }

    case 'mark_delivered': {
      store.markMessageDelivered(params.msgId, params.repoRoot || null);
      return { ok: true };
    }

    case 'list_messages': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return {
        messages: store.listMessages(repo.repoKey, {
          sessionId: params.sessionId,
          limit: params.limit || 30,
          crossTeamOnly: Boolean(params.crossTeamOnly),
        }),
      };
    }

    case 'find_reply': {
      return { reply: store.findReply(params.replyToMsgId, params.toSessionId) };
    }

    // --- Global Machine Resource Scheduler (`__machine__`) ---

    case 'resource_profile': {
      const prof = store.setResourceProfile(params);
      notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'profile', session_id: prof.session_id });
      return prof;
    }

    case 'resource_reserve': {
      const caps = monitor.getCapacities();
      const res = store.reserveResources({ ...params, caps });
      notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'reserve', id: res.reservation.id });
      for (const msg of (res.notifications || [])) {
        notify('message', msg);
      }
      return res;
    }

    case 'resource_activate': {
      const caps = monitor.getCapacities();
      const res = store.activateReservation({ ...params, caps });
      notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'activate', id: res.reservation.id });
      for (const msg of (res.notifications || [])) {
        notify('message', msg);
      }
      return res;
    }

    case 'resource_release': {
      const caps = monitor.getCapacities();
      const res = store.releaseReservation({ ...params, caps });
      notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'release', id: res.reservation.id });
      return res;
    }

    case 'resource_extend': {
      const caps = monitor.getCapacities();
      const res = store.extendReservation({ ...params, caps });
      notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'extend', id: res.reservation.id });
      for (const msg of (res.notifications || [])) {
        notify('message', msg);
      }
      return res;
    }

    case 'resource_sweep': {
      const hw = monitor.getSnapshot({ force: true });
      const caps = {
        gpuCount: hw.gpus.length,
        gpuIds: hw.gpus.map((g) => g.id),
        ramTotalMb: hw.ram.totalMb,
        ramReservableMb: hw.ram.reservableMb,
        cpuCores: hw.cpu.logicalCores,
        netCapacityPct: 100,
        diskCapacityPct: 100,
      };
      const res = store.sweepAbandonedReservations({
        hardwareSnapshot: hw,
        caps,
        challengeGraceMs: params.challengeGraceMs,
      });
      if (res.challenged.length || res.reclaimed.length) {
        notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'sweep', ...res });
      }
      return res;
    }

    // --- User center (AI <-> user) ---

    case 'user_reserve': {
      const res = requestUserReservation(store, params);
      notify('notification', { repo_key: GLOBAL_REPO_KEY, id: res.notification.id, status: res.notification.status });
      notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'user_reserve', id: res.reservation.id });
      return res;
    }

    case 'user_ask': {
      const res = askUser(store, params);
      notify('notification', { repo_key: GLOBAL_REPO_KEY, id: res.notification.id, status: res.notification.status });
      return res;
    }

    case 'user_resolve': {
      const n = resolveNotification(store, params);
      notify('notification', { repo_key: GLOBAL_REPO_KEY, id: n.id, status: n.status });
      return { notification: n };
    }

    case 'user_cancel': {
      const n = cancelUserItem(store, params);
      notify('notification', { repo_key: GLOBAL_REPO_KEY, id: n.id, status: n.status });
      return { notification: n };
    }

    case 'user_list': {
      return { items: listUserItems(store, { sessionId: params.sessionId || null, status: params.status || 'all' }) };
    }

    case 'notifications_list': {
      return {
        notifications: listUserItems(store, { status: params.status || 'pending', limit: params.limit || 100 }),
        pending_count: store.listNotifications({ status: 'pending', limit: 500 }).length,
        to_notify: store.listOsPendingNotifications(),
        quiet_now: isQuietNow(store.getUserSettings()),
      };
    }

    case 'notification_respond': {
      const res = respondToNotification(store, params);
      for (const m of res.messages) {
        notify('message', m);
        if (m.reply_to) notify(`reply:${m.reply_to}`, m);
      }
      notify('notification', { repo_key: GLOBAL_REPO_KEY, id: res.notification.id, status: res.notification.status });
      if (res.reservation) notify('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'user_respond', id: res.reservation.id });
      return res;
    }

    case 'settings_get': {
      return store.getUserSettings();
    }

    case 'settings_set': {
      const settings = store.setUserSettings(params.patch || params);
      notify('notification', { repo_key: GLOBAL_REPO_KEY, kind: 'settings' });
      return settings;
    }

    case 'resource_schedule_md': {
      const hw = monitor.getSnapshot();
      return { markdown: store.exportScheduleMd(hw) };
    }

    case 'machine_snapshot': {
      const includeHardware = params.includeHardware !== false;
      const hardware = includeHardware ? monitor.getSnapshot({ recordHistory: Boolean(params.recordHistory) }) : null;
      return {
        timestamp: Date.now(),
        hardware,
        history: includeHardware ? monitor.getHistory() : [],
        teams: store.listTeams(),
        profiles: store.listResourceProfiles(),
        reservations: store.listReservations({ activeOnly: false, includeCompleted: false }),
        cross_messages: store.listMessages(GLOBAL_REPO_KEY, { crossTeamOnly: true, limit: 30 }),
        stats: store.getRepoStats(null),
      };
    }

    // --- Tasks, Locks, Context ---

    case 'task_create': {
      const repo = resolveRepoInfo(params.repoPath || process.cwd());
      const out = store.createTask({
        repoKey: repo.repoKey,
        createdBy: params.sessionId,
        title: params.title,
        spec: params.spec,
        refs: params.refs,
        assignTo: params.assignTo,
        targetTeam: params.targetTeam || null,
        repoPath: repo.repoRoot,
        autoNotify: params.autoNotify !== false,
      });
      notify('task', { repo_key: repo.repoKey, task_id: out.task.id, status: out.task.status });
      if (out.notification) {
        const list = out.notification.broadcast ? out.notification.sent : [out.notification];
        for (const m of list) notify('message', m);
      }
      return out;
    }

    case 'task_claim': {
      const task = store.claimTask({ taskId: params.taskId, sessionId: params.sessionId });
      notify('task', { repo_key: task.repo_key, task_id: task.id, status: task.status });
      return { task };
    }

    case 'task_submit': {
      const repo = resolveRepoInfo(params.repoPath || process.cwd());
      const out = store.submitTask({
        taskId: params.taskId,
        sessionId: params.sessionId,
        notes: params.notes,
        refs: params.refs,
        repoPath: repo.repoRoot,
        autoNotify: params.autoNotify !== false,
      });
      notify('task', { repo_key: out.task.repo_key, task_id: out.task.id, status: out.task.status });
      if (out.notification) notify('message', out.notification);
      return out;
    }

    case 'task_review': {
      const repo = resolveRepoInfo(params.repoPath || process.cwd());
      const out = store.reviewTask({
        taskId: params.taskId,
        sessionId: params.sessionId,
        verdict: params.verdict,
        notes: params.notes,
        refs: params.refs,
        repoPath: repo.repoRoot,
        autoNotify: params.autoNotify !== false,
      });
      notify('task', { repo_key: out.task.repo_key, task_id: out.task.id, status: out.task.status });
      if (out.notification) notify('message', out.notification);
      return out;
    }

    case 'task_cancel': {
      const repo = resolveRepoInfo(params.repoPath || process.cwd());
      const out = store.cancelTask({
        taskId: params.taskId,
        sessionId: params.sessionId,
        notes: params.notes,
        repoPath: repo.repoRoot,
      });
      notify('task', { repo_key: out.task.repo_key, task_id: out.task.id, status: out.task.status });
      if (out.notification) notify('message', out.notification);
      return out;
    }

    case 'task_list': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return { tasks: store.listTasks(repo.repoKey, { status: params.status, limit: params.limit || 30 }) };
    }

    case 'lock_acquire': {
      const isGlobal = Boolean(params.isGlobal || params.repoKey === GLOBAL_REPO_KEY);
      const repo = isGlobal ? { repoKey: GLOBAL_REPO_KEY, repoRoot: null } : resolveRepoInfo(params.repoPath || process.cwd());
      const res = store.acquireLocks({
        repoKey: repo.repoKey,
        repoRoot: repo.repoRoot,
        sessionId: params.sessionId,
        paths: params.paths,
        ttlSec: params.ttlSec,
        taskId: params.taskId,
        reason: params.reason,
      });
      if (res.ok) {
        notify('lock', { repo_key: repo.repoKey, session_id: params.sessionId, acquired: res.acquired });
      }
      return res;
    }

    case 'lock_release': {
      const isGlobal = Boolean(params.isGlobal || params.repoKey === GLOBAL_REPO_KEY);
      const repo = isGlobal ? { repoKey: GLOBAL_REPO_KEY, repoRoot: null } : resolveRepoInfo(params.repoPath || process.cwd());
      const res = store.releaseLocks({
        repoKey: repo.repoKey,
        repoRoot: repo.repoRoot,
        sessionId: params.sessionId,
        paths: params.paths,
        force: Boolean(params.force),
      });
      notify('lock', { repo_key: repo.repoKey, session_id: params.sessionId, released: res.released });
      return res;
    }

    case 'lock_list': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return { locks: store.listLocks(repo.repoKey) };
    }

    case 'context_set': {
      const isGlobal = Boolean(params.isGlobal || params.repoKey === GLOBAL_REPO_KEY);
      const repo = isGlobal ? { repoKey: GLOBAL_REPO_KEY, repoRoot: process.cwd() } : resolveRepoInfo(params.repoPath || process.cwd());
      const rec = store.setContext({
        repoKey: repo.repoKey,
        key: params.key,
        value: params.value,
        updatedBy: params.sessionId,
        expectedVersion: params.expectedVersion,
        repoPath: repo.repoRoot,
        notify: params.notify !== false,
      });
      notify('context', { repo_key: repo.repoKey, key: rec.key, version: rec.version });
      return rec;
    }

    case 'context_get': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return { context: store.getContext(repo.repoKey, params.key) };
    }

    case 'context_list': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return { contexts: store.listContexts(repo.repoKey) };
    }

    case 'context_delete': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      const res = store.deleteContext(repo.repoKey, params.key);
      notify('context', { repo_key: repo.repoKey, key: params.key, deleted: res.deleted });
      return res;
    }

    case 'snapshot': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return store.getRepoSnapshot(repo.repoKey, params.sessionId || null);
    }

    case 'stats': {
      const repo = params.repoKey ? { repoKey: params.repoKey } : resolveRepoInfo(params.repoPath || process.cwd());
      return store.getRepoStats(repo.repoKey);
    }

    default:
      throw new Error(`Unknown bridge action: ${action}`);
  }
}

export async function startDaemon({
  port = Number(process.env.AGY_CLAUDE_BRIDGE_PORT || DEFAULT_PORT),
  host = '127.0.0.1',
  dbPath = getDbPath(),
  writeInfo = true,
  token = crypto.randomBytes(24).toString('hex'),
} = {}) {
  const store = new BridgeStore(dbPath);
  const monitor = new HardwareMonitor();
  const uiCsrfToken = crypto.randomBytes(18).toString('hex');
  const bus = new EventEmitter();
  bus.setMaxListeners(200);
  const sseClients = new Set();

  const emitEvent = (eventType, payload = {}) => {
    bus.emit(eventType, payload);
    const frame = `data: ${JSON.stringify({ event: eventType, payload, ts: Date.now() })}\n\n`;
    for (const client of sseClients) {
      if (client.repoKey && client.repoKey !== GLOBAL_REPO_KEY && payload.repo_key && client.repoKey !== payload.repo_key && eventType !== 'resource' && eventType !== 'notification') {
        continue;
      }
      if (client.sessionId && eventType === 'message' && payload.to_session && client.sessionId !== payload.to_session) {
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  // Seed initial hardware point
  monitor.getSnapshot({ recordHistory: true });

  // Background 3s hardware history sampler (only active while UI clients connected)
  const hwTimer = setInterval(() => {
    if (sseClients.size > 0) {
      monitor.getSnapshot({ recordHistory: true });
    }
  }, 3000);
  hwTimer.unref?.();

  // Background 15s reminder ticker (start/end countdown reminders)
  const reminderTimer = setInterval(() => {
    try {
      const sent = store.checkReminders();
      if (sent.length > 0) {
        emitEvent('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'reminder', count: sent.length });
      }
      for (const id of store.checkUnclaimedTasks()) {
        emitEvent('task', { repo_key: store.getTask(id).repo_key, task_id: id, kind: 'unclaimed' });
      }
      const advanced = store.advanceUserReservations();
      for (const m of advanced.messages || []) {
        emitEvent('message', m);
        if (m.reply_to) emitEvent(`reply:${m.reply_to}`, m);
      }
      if (advanced.changed.length > 0 || advanced.notifications.length > 0) {
        emitEvent('notification', { repo_key: GLOBAL_REPO_KEY, kind: 'tick', changed: advanced.changed.length });
        emitEvent('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'user_tick' });
      }
    } catch { /* non-fatal */ }
  }, 15000);
  reminderTimer.unref?.();

  const httpMcpClient = {
    async call(action, params) {
      return executeBridgeAction(store, action, params, emitEvent, monitor);
    },
    async wait({ kind, sessionId, replyToMsgId, timeoutSec, repoRoot }) {
      return waitForEvent({ store, bus, kind, sessionId, replyToMsgId, timeoutSec, repoRoot });
    },
  };
  const mcpHandler = createMcpHandler({ client: httpMcpClient, engine: 'cli' });

  const isLocalOrigin = (origin) => {
    if (!origin) return true;
    try {
      const u = new URL(origin);
      return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    } catch {
      return false;
    }
  };

  const verifyUiMutation = (req, res) => {
    if (!isLocalOrigin(req.headers.origin)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
      return false;
    }
    if (req.headers['x-ui-csrf'] !== uiCsrfToken) {
      sendJson(res, 403, { ok: false, error: 'Invalid UI CSRF token' });
      return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-bridge-token, x-ui-csrf');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        api: DAEMON_API,
        pid: process.pid,
        uptime_sec: Math.round(process.uptime()),
        sse_clients: sseClients.size,
      });
      return;
    }

    if ((url.pathname === '/' || url.pathname === '/dashboard') && req.method === 'GET') {
      const addr = server.address();
      const html = renderDashboardHtml({
        defaultPort: typeof addr === 'object' && addr ? addr.port : port,
        uiCsrfToken,
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (url.pathname === '/api/repos' && req.method === 'GET') {
      sendJson(res, 200, { repos: store.listAllRepos() });
      return;
    }

    if (url.pathname === '/api/machine' && req.method === 'GET') {
      const snap = executeBridgeAction(store, 'machine_snapshot', { includeHardware: true, recordHistory: true }, null, monitor);
      sendJson(res, 200, snap);
      return;
    }

    if (url.pathname === '/api/notifications' && req.method === 'GET') {
      const status = url.searchParams.get('status') || 'pending';
      sendJson(res, 200, executeBridgeAction(store, 'notifications_list', { status }, emitEvent, monitor));
      return;
    }

    if (url.pathname === '/api/notification-settings' && req.method === 'GET') {
      sendJson(res, 200, store.getUserSettings());
      return;
    }

    if (url.pathname === '/api/ui/notifications/respond' && req.method === 'POST') {
      if (!verifyUiMutation(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const result = executeBridgeAction(store, 'notification_respond', {
          id: body.id,
          action: body.action,
          text: body.text || '',
          startAt: body.start_at ?? null,
          durationMin: body.duration_min ?? null,
        }, emitEvent, monitor);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/ui/notifications/mark-notified' && req.method === 'POST') {
      if (!verifyUiMutation(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 500) : [];
        store.markOsNotified(ids, Date.now());
        sendJson(res, 200, { ok: true, marked: ids.length });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/ui/notification-settings' && req.method === 'POST') {
      if (!verifyUiMutation(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const result = executeBridgeAction(store, 'settings_set', { patch: body }, emitEvent, monitor);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/snapshot' && req.method === 'GET') {
      const repoKey = url.searchParams.get('repo_key');
      if (!repoKey) {
        sendJson(res, 400, { error: 'repo_key required' });
        return;
      }
      sendJson(res, 200, store.getRepoSnapshot(repoKey));
      return;
    }

    // --- CSRF-protected Dashboard User Actions ---

    if (url.pathname === '/api/ui/reserve-user' && req.method === 'POST') {
      if (!verifyUiMutation(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const result = executeBridgeAction(store, 'resource_reserve', {
          ownerType: 'user',
          preset: body.preset || 'gaming',
          resources: body.resources || [],
          startAt: body.startAt || 'now',
          durationMin: Number(body.durationMin) || 120,
          reason: body.reason || 'Uso pessoal do usuário',
        }, emitEvent, monitor);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/ui/cancel-reservation' && req.method === 'POST') {
      if (!verifyUiMutation(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const attention = cancelAttentionReservation(store, String(body.id || ''));
        if (attention) {
          for (const m of attention.messages) emitEvent('message', m);
          emitEvent('notification', { repo_key: GLOBAL_REPO_KEY, id: attention.notification.id, status: attention.notification.status });
          emitEvent('resource', { repo_key: GLOBAL_REPO_KEY, kind: 'user_respond', id: body.id });
          sendJson(res, 200, { ok: true, result: attention });
          return;
        }
        const result = executeBridgeAction(store, 'resource_release', {
          reservationId: body.id,
          status: body.status || 'cancelled',
          force: true,
        }, emitEvent, monitor);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (url.pathname === '/api/ui/send-message' && req.method === 'POST') {
      if (!verifyUiMutation(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const result = executeBridgeAction(store, 'send_message', {
          repoPath: process.cwd(),
          fromSessionId: 'user-owner',
          fromEngine: 'cli',
          scope: body.scope || 'open-team',
          targetTeam: body.targetTeam || null,
          to: body.to || (body.scope === 'cross-team' ? `team:${body.targetTeam}` : 'open-team'),
          type: body.type || 'STATUS',
          priority: body.priority || 'high',
          summary: body.summary,
          action: body.action || '',
        }, emitEvent, monitor);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    // SSE stream
    if (url.pathname === '/events' && req.method === 'GET') {
      const repoKey = url.searchParams.get('repo_key') || null;
      const sessionId = url.searchParams.get('session_id') || null;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');

      const client = { res, repoKey, sessionId };
      sseClients.add(client);

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(client);
        }
      }, 20000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(client);
      });
      return;
    }

    // Authenticated RPC endpoint
    if (url.pathname === '/rpc' && req.method === 'POST') {
      if (req.headers['x-bridge-token'] !== token) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = executeBridgeAction(store, body.action, body.params || {}, emitEvent, monitor);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message, code: err.code || 'RPC_ERROR' });
      }
      return;
    }

    // Authenticated long-poll wait endpoint
    if (url.pathname === '/wait' && req.method === 'POST') {
      if (req.headers['x-bridge-token'] !== token) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = await waitForEvent({
          store,
          bus,
          kind: body.kind,
          sessionId: body.sessionId,
          replyToMsgId: body.replyToMsgId,
          timeoutSec: body.timeoutSec,
          repoRoot: body.repoRoot,
        });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    // Streamable HTTP MCP endpoint
    if (url.pathname === '/mcp' && req.method === 'POST') {
      try {
        const rpc = await readJsonBody(req);
        const reply = await mcpHandler.handleMessage(rpc);
        if (!reply) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, reply);
      } catch (err) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err.message },
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  const boundPort = await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && port !== 0) {
        server.removeListener('error', onError);
        server.listen(0, host, () => resolve(server.address().port));
      } else {
        reject(err);
      }
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });

  const info = {
    api: DAEMON_API,
    pid: process.pid,
    host,
    port: boundPort,
    token,
    dbPath,
    startedAt: Date.now(),
  };

  if (writeInfo) {
    const infoPath = getDaemonInfoPath();
    writeJsonAtomic(infoPath, info);
    try { fs.chmodSync(infoPath, 0o600); } catch { /* Windows */ }
  }

  const close = () => new Promise((resolve) => {
    clearInterval(hwTimer);
    clearInterval(reminderTimer);
    for (const c of sseClients) {
      try { c.res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    server.close(() => {
      store.close();
      if (writeInfo) {
        try {
          const cur = readDaemonInfo();
          if (cur && cur.pid === process.pid) {
            fs.unlinkSync(getDaemonInfoPath());
          }
        } catch { /* ignore */ }
      }
      resolve();
    });
  });

  return { server, store, bus, monitor, info, uiCsrfToken, close };
}

function waitForEvent({ store, bus, kind, sessionId, replyToMsgId, timeoutSec = 60, repoRoot = null }) {
  const timeoutMs = Math.max(100, Math.min(300, Number(timeoutSec) || 60) * 1000);

  if (kind === 'reply') {
    const existing = store.findReply(replyToMsgId, sessionId);
    if (existing) {
      store.markMessageDelivered(existing.id, repoRoot);
      return { found: true, timed_out: false, reply: existing };
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        bus.removeListener(`reply:${replyToMsgId}`, onReply);
        resolve(val);
      };
      const onReply = () => {
        const found = store.findReply(replyToMsgId, sessionId);
        if (found) {
          store.markMessageDelivered(found.id, repoRoot);
          done({ found: true, timed_out: false, reply: found });
        }
      };
      const timer = setTimeout(() => {
        done({ found: false, timed_out: true, reply: null });
      }, timeoutMs);
      bus.on(`reply:${replyToMsgId}`, onReply);
    });
  }

  const immediate = store.consumePendingMessages(sessionId, { repoRoot });
  if (immediate.length > 0) {
    return Promise.resolve({ found: true, timed_out: false, messages: immediate });
  }

  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bus.removeListener('message', onMsg);
      resolve(val);
    };
    const onMsg = (payload) => {
      if (payload && payload.to_session === sessionId) {
        const msgs = store.consumePendingMessages(sessionId, { repoRoot });
        if (msgs.length > 0) {
          done({ found: true, timed_out: false, messages: msgs });
        }
      }
    };
    const timer = setTimeout(() => {
      done({ found: false, timed_out: true, messages: [] });
    }, timeoutMs);
    bus.on('message', onMsg);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}
