import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  getSessionHomePath,
  isSameProject,
  ensureDir,
  ensureGitExclude,
  getDbPath,
  getLocksSnapshotPath,
  getSignalsDir,
  getWakeFilePath,
  matchesLockPattern,
  resolveRepoInfo,
  toRepoRelativePath,
  writeJsonAtomic,
} from './paths.mjs';
import {
  computeWireMetrics,
  deriveSessionId,
  formatCompactMessage,
  generateId,
  normalizeRefs,
  preparePayload,
  sanitizeMsgType,
  sanitizePriority,
  WAKE_TYPES,
} from './protocol.mjs';
import {
  ABANDON_CHALLENGE_GRACE_MS,
  ABANDON_START_GRACE_MS,
  AGENT_PRIORITY_LEVEL,
  buildCudaEnvHint,
  buildUserPresetRequests,
  checkWindowCapacity,
  computeCascadeShifts,
  END_REMINDER_LONG_LEAD_MS,
  END_REMINDER_SHORT_LEAD_MS,
  exportScheduleMarkdown,
  findEarliestSlot,
  formatLocalShort,
  formatResourcesShort,
  getDefaultMachineCaps,
  parseReservationResources,
  parseResourceSpecs,
  parseTimeInput,
  pickEarliestGpuCombination,
  resolveElasticGpuCount,
  START_REMINDER_LEAD_MS,
  USER_PRIORITY_LEVEL,
  ACTIVE_RESERVATION_STATUSES,
  parseClockHHMM,
  reservationHoldsUser,
  USER_RESOURCE,
} from './resources.mjs';
import { advanceUserReservations as advanceUserReservationsImpl, evaluateNotificationRules, reopenUserReservationRequest } from './user-center.mjs';
import { isGpuIdleForSweep } from './hardware.mjs';

export const GLOBAL_REPO_KEY = '__machine__';
export const ACTIVE_SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
export const DEFAULT_LOCK_TTL_SEC = 600; // 10 minutes
export const MAX_LOCK_TTL_SEC = 3600; // 1 hour

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL,
  native_id TEXT,
  alias TEXT,
  role TEXT,
  repo_key TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  team_name TEXT,
  paired_with TEXT,
  focus TEXT,
  pid INTEGER,
  status TEXT DEFAULT 'active',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  banner_injected INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sessions_repo ON sessions(repo_key, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'team',
  from_session TEXT NOT NULL,
  from_team TEXT,
  to_session TEXT NOT NULL,
  to_team TEXT,
  reply_to TEXT,
  task_id TEXT,
  type TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  summary TEXT NOT NULL,
  action TEXT,
  refs_json TEXT,
  body_inline TEXT,
  artifact_path TEXT,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  wire_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  acked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages(to_session, status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_repo ON messages(repo_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(reply_to);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  title TEXT NOT NULL,
  spec TEXT,
  refs_json TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL,
  assigned_to TEXT,
  reviewer TEXT,
  review_notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_repo ON tasks(repo_key, updated_at DESC);

CREATE TABLE IF NOT EXISTS locks (
  repo_key TEXT NOT NULL,
  pattern TEXT NOT NULL,
  session_id TEXT NOT NULL,
  task_id TEXT,
  reason TEXT,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (repo_key, pattern)
);

CREATE TABLE IF NOT EXISTS contexts (
  repo_key TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repo_key, key)
);

CREATE TABLE IF NOT EXISTS resource_profiles (
  session_id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  team_name TEXT NOT NULL,
  gpu_req TEXT NOT NULL DEFAULT '0',
  ram_mb INTEGER DEFAULT 0,
  cpu_cores INTEGER DEFAULT 0,
  net_pct INTEGER DEFAULT 0,
  notes TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_reservations (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL DEFAULT 'agent',
  priority_level INTEGER NOT NULL DEFAULT 10,
  session_id TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  repo_root TEXT,
  team_name TEXT NOT NULL,
  resources_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  reason TEXT,
  env_hint TEXT,
  challenged_at INTEGER,
  notified_start_soon INTEGER DEFAULT 0,
  notified_end_soon INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_res_status_time ON resource_reservations(status, start_at ASC);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  from_session TEXT,
  from_team TEXT,
  repo_key TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  summary TEXT NOT NULL,
  action TEXT,
  refs_json TEXT,
  body_inline TEXT,
  artifact_path TEXT,
  reservation_id TEXT,
  origin_msg_id TEXT,
  reply_msg_id TEXT,
  response_text TEXT,
  responded_at INTEGER,
  os_notified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications(status, created_at DESC);

CREATE TABLE IF NOT EXISTS user_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const AUTONOMY_LEVELS = Object.freeze(['por_tamanho', 'livre', 'sempre_perguntar']);
export const SCRIPT_AUTHORS = Object.freeze(['perguntar', 'claude', 'antigravity', 'codex']);

export const DEFAULT_USER_SETTINGS = Object.freeze({
  availability: { from: '09:00', to: '22:00' },
  min_lead_min: 15,
  quiet_hours: { enabled: false, from: '23:00', to: '08:00' },
  notification_rules: [
    { id: 'default-blocker', enabled: true, types: ['BLOCKER'], min_priority: null, teams: [], scopes: [], os_notify: true },
    { id: 'default-urgent', enabled: true, types: [], min_priority: 'urgent', teams: [], scopes: [], os_notify: true },
  ],
  autonomy: 'por_tamanho',
  script_author: 'perguntar',
  listen: { claude: true, codex: true, antigravity: true },
  wake_limit: 10,
});

const UNCLAIMED_AFTER_MS = 5 * 60000;
const UNCLAIMED_MAX_AGE_MS = 60 * 60000;

const NOTIFICATION_COLUMNS = [
  'kind', 'status', 'from_session', 'from_team', 'repo_key', 'priority', 'summary', 'action',
  'refs_json', 'body_inline', 'artifact_path', 'reservation_id', 'origin_msg_id', 'reply_msg_id',
  'response_text', 'responded_at', 'os_notified_at',
];

function settingsError(detail) {
  const err = new Error(`INVALID_SETTINGS: ${detail}`);
  err.code = 'INVALID_SETTINGS';
  return err;
}

function validateClockWindow(name, win) {
  if (!win || typeof win !== 'object') throw settingsError(`${name} must be an object with from/to.`);
  try {
    parseClockHHMM(win.from);
    parseClockHHMM(win.to);
  } catch (e) {
    throw settingsError(`${name}: ${e.message}`);
  }
}

function payload0Action(action) {
  return action ? String(action).trim().replace(/\r?\n+/g, ' ').slice(0, 320) : '';
}

function userResourceReadonly(res) {
  const err = new Error(`USER_RESOURCE_READONLY: #${res.id} is time on the user's agenda; use bridge_user cancel/resolve instead.`);
  err.code = 'USER_RESOURCE_READONLY';
  return err;
}

const CLOSED_TASK_STATUSES = ['approved', 'cancelled'];

function taskError(code, detail) {
  const err = new Error(`${code}: ${detail}`);
  err.code = code;
  return err;
}

function hydrateNotification(row) {
  if (!row) return null;
  return { ...row, refs: safeParseArray(row.refs_json) };
}

export function deriveTeamName(repoKey, customName = null) {
  if (customName && String(customName).trim()) {
    return String(customName).trim();
  }
  if (!repoKey) return 'default';
  if (repoKey === GLOBAL_REPO_KEY) return 'machine';
  const match = String(repoKey).match(/^(.+)-[0-9a-f]{12}$/);
  return match ? match[1] : String(repoKey);
}

export class BridgeStore {
  constructor(dbPath = getDbPath()) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;'); // primeiro: os comandos seguintes já podem esperar o banco
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA_SQL);
    this._migrateLegacySchema();
  }

  _migrateLegacySchema() {
    const ensureColumn = (table, col, def) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
      }
    };
    ensureColumn('sessions', 'team_name', 'TEXT');
    ensureColumn('messages', 'scope', "TEXT NOT NULL DEFAULT 'team'");
    ensureColumn('messages', 'from_team', 'TEXT');
    ensureColumn('messages', 'to_team', 'TEXT');
    ensureColumn('tasks', 'unclaimed_notified', 'INTEGER NOT NULL DEFAULT 0');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_messages_scope ON messages(scope, created_at DESC);');
  }

  // ---------------------------------------------------------------------------
  // User center storage (notifications + user settings)
  // ---------------------------------------------------------------------------

  getUserSettings() {
    const rows = this.db.prepare('SELECT key, value FROM user_settings').all();
    const saved = {};
    for (const r of rows) {
      try { saved[r.key] = JSON.parse(r.value); } catch { /* ignore corrupt */ }
    }
    return structuredClone({
      ...DEFAULT_USER_SETTINGS,
      ...saved,
      listen: { ...DEFAULT_USER_SETTINGS.listen, ...saved.listen },
    });
  }

  setUserSettings(patch = {}) {
    const allowed = Object.keys(DEFAULT_USER_SETTINGS);
    for (const key of Object.keys(patch)) {
      if (!allowed.includes(key)) throw settingsError(`unknown setting "${key}".`);
    }
    if (patch.availability !== undefined) validateClockWindow('availability', patch.availability);
    if (patch.quiet_hours !== undefined) {
      validateClockWindow('quiet_hours', patch.quiet_hours);
      patch = { ...patch, quiet_hours: { ...patch.quiet_hours, enabled: Boolean(patch.quiet_hours.enabled) } };
    }
    if (patch.min_lead_min !== undefined) {
      const v = Number(patch.min_lead_min);
      if (!Number.isFinite(v) || v < 0 || v > 1440) throw settingsError('min_lead_min must be between 0 and 1440.');
      patch = { ...patch, min_lead_min: Math.round(v) };
    }
    if (patch.notification_rules !== undefined && !Array.isArray(patch.notification_rules)) {
      throw settingsError('notification_rules must be an array.');
    }
    if (patch.autonomy !== undefined && !AUTONOMY_LEVELS.includes(patch.autonomy)) {
      throw settingsError(`autonomy must be one of: ${AUTONOMY_LEVELS.join(', ')}.`);
    }
    if (patch.script_author !== undefined && !SCRIPT_AUTHORS.includes(patch.script_author)) {
      throw settingsError(`script_author must be one of: ${SCRIPT_AUTHORS.join(', ')}.`);
    }
    if (patch.wake_limit !== undefined) {
      const v = Number(patch.wake_limit);
      if (!Number.isInteger(v) || v < 1 || v > 100) throw settingsError('wake_limit must be an integer between 1 and 100.');
      patch = { ...patch, wake_limit: v };
    }
    if (patch.listen !== undefined) {
      const engines = Object.keys(DEFAULT_USER_SETTINGS.listen);
      if (!patch.listen || typeof patch.listen !== 'object') throw settingsError('listen must be an object.');
      const merged = this.getUserSettings().listen;
      for (const [engine, on] of Object.entries(patch.listen)) {
        if (!engines.includes(engine)) throw settingsError(`listen: unknown engine "${engine}".`);
        merged[engine] = Boolean(on);
      }
      patch = { ...patch, listen: merged };
    }
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO user_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    for (const [key, value] of Object.entries(patch)) {
      stmt.run(key, JSON.stringify(value), now);
    }
    return this.getUserSettings();
  }

  insertNotification(fields = {}) {
    const now = Number(fields.created_at) || Date.now();
    const id = fields.id || generateId('n');
    const row = {
      status: 'pending',
      priority: 'normal',
      ...fields,
      refs_json: fields.refs_json ?? JSON.stringify(normalizeRefs(fields.refs)),
      summary: String(fields.summary || '').trim().slice(0, 320),
    };
    const cols = NOTIFICATION_COLUMNS.filter((c) => row[c] !== undefined);
    this.db.prepare(`
      INSERT INTO notifications (id, ${cols.join(', ')}, created_at, updated_at)
      VALUES (?, ${cols.map(() => '?').join(', ')}, ?, ?)
    `).run(id, ...cols.map((c) => row[c] ?? null), now, now);
    return this.getNotification(id);
  }

  updateNotification(id, fields = {}) {
    const patch = { ...fields };
    if (patch.refs !== undefined) {
      patch.refs_json = JSON.stringify(normalizeRefs(patch.refs));
    }
    const cols = NOTIFICATION_COLUMNS.filter((c) => patch[c] !== undefined);
    if (cols.length > 0) {
      this.db.prepare(`UPDATE notifications SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...cols.map((c) => patch[c] ?? null), Number(patch.updated_at) || Date.now(), id);
    }
    return this.getNotification(id);
  }

  getNotification(id) {
    this.advanceUserReservations();
    return hydrateNotification(this.db.prepare('SELECT * FROM notifications WHERE id = ?').get(id));
  }

  listNotifications({ status = 'pending', sessionId = null, limit = 100 } = {}) {
    this.advanceUserReservations();
    const where = [];
    const args = [];
    if (status && status !== 'all') {
      where.push('status = ?');
      args.push(status);
    }
    if (sessionId) {
      where.push('from_session = ?');
      args.push(sessionId);
    }
    const sql = `SELECT * FROM notifications ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.max(1, Math.min(500, Number(limit) || 100))).map(hydrateNotification);
  }

  /**
   * Record a message addressed to the user (`to_session = 'user-owner'`). It is
   * delivered immediately (the user reads it through the notification center) and
   * serves as the `reply_to` anchor for the user's answer.
   */
  insertUserBoundMessage({ fromSession, fromTeam, repoKey, repoRoot, type = 'USER_REQUEST', priority = 'normal', summary, action = '', refs = [], body = '', nowMs = Date.now() }) {
    const msgId = generateId('m');
    const payload = preparePayload({ msgId, repoRoot, summary, action, refs, body });
    const cleanType = sanitizeMsgType(type);
    const cleanPriority = sanitizePriority(priority);
    const compact = formatCompactMessage({
      id: msgId, from_session: fromSession, type: cleanType, priority: cleanPriority,
      summary: payload.summary, action: payload.action, refs: payload.refs, body_inline: payload.bodyInline,
    });
    const metrics = computeWireMetrics(payload.rawBytes, compact);
    this.db.prepare(`
      INSERT INTO messages (
        id, repo_key, scope, from_session, from_team, to_session, to_team, reply_to, task_id,
        type, priority, summary, action, refs_json, body_inline,
        artifact_path, raw_bytes, wire_bytes, status, created_at, delivered_at
      ) VALUES (?, ?, 'cross-team', ?, ?, 'user-owner', 'user', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'delivered', ?, ?)
    `).run(
      msgId, repoKey, fromSession, fromTeam || null, cleanType, cleanPriority, payload.summary,
      payload.action || null, JSON.stringify(payload.refs), payload.bodyInline || null, payload.artifactPath,
      metrics.rawBytes, metrics.wireBytes, nowMs, nowMs,
    );
    return {
      id: msgId,
      type: cleanType,
      priority: cleanPriority,
      summary: payload.summary,
      action: payload.action,
      refs: payload.refs,
      body_inline: payload.bodyInline,
      artifact_path: payload.artifactPath,
    };
  }

  /** Time-driven transitions of attention reservations; re-entrancy safe, called lazily on reads. */
  advanceUserReservations(nowMs = Date.now()) {
    if (this._advancingUser) return { changed: [], notifications: [], messages: [] };
    this._advancingUser = true;
    try {
      return advanceUserReservationsImpl(this, nowMs);
    } finally {
      this._advancingUser = false;
    }
  }

  listOsPendingNotifications() {
    // Only items still waiting for the user: closed ones must not pile up or pop later.
    return this.db.prepare("SELECT * FROM notifications WHERE os_notified_at IS NULL AND status = 'pending' ORDER BY created_at ASC, rowid ASC").all().map(hydrateNotification);
  }

  markOsNotified(ids = [], ts = Date.now()) {
    const stmt = this.db.prepare('UPDATE notifications SET os_notified_at = ? WHERE id = ?');
    for (const id of ids) stmt.run(ts, id);
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  prepareRepoDirs(repoRoot) {
    if (!repoRoot) return;
    ensureDir(getSignalsDir(repoRoot));
    ensureGitExclude(repoRoot);
  }

  // ---------------------------------------------------------------------------
  // Sessions & Teams
  // ---------------------------------------------------------------------------

  registerSession({
    sessionId,
    engine = 'cli',
    nativeId = null,
    alias = null,
    role = null,
    teamName = null,
    repoPath = null,
    focus = null,
    pid = null,
    status = 'active',
    markBannerInjected = false,
  }) {
    let repo = resolveRepoInfo(repoPath || process.cwd());
    const id = sessionId && String(sessionId).trim()
      ? String(sessionId).trim()
      : deriveSessionId(engine, nativeId);
    const now = Date.now();

    const existing = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    if (isSameProject(repo, existing?.repo_root)) {
      repo = resolveRepoInfo(existing.repo_root);
    }
    const resolvedTeam = deriveTeamName(repo.repoKey, teamName);
    try {
      writeJsonAtomic(getSessionHomePath(this.dbPath, id), { repo_root: repo.repoRoot });
    } catch {
      // sem o registro, o hook só se apresenta de novo
    }
    if (existing) {
      this.db.prepare(`
        UPDATE sessions SET
          engine = ?,
          native_id = COALESCE(?, native_id),
          alias = COALESCE(?, alias),
          role = COALESCE(?, role),
          team_name = COALESCE(?, team_name, ?),
          repo_key = ?,
          repo_root = ?,
          focus = COALESCE(?, focus),
          pid = COALESCE(?, pid),
          status = ?,
          last_seen_at = ?,
          banner_injected = CASE WHEN ? = 1 THEN 1 ELSE banner_injected END
        WHERE id = ?
      `).run(
        engine || existing.engine,
        nativeId || null,
        alias ? String(alias).trim() : null,
        role ? String(role).trim() : null,
        teamName ? String(teamName).trim() : null,
        resolvedTeam,
        repo.repoKey,
        repo.repoRoot,
        focus ? String(focus).trim() : null,
        pid || null,
        status || 'active',
        now,
        markBannerInjected ? 1 : 0,
        id,
      );
    } else {
      this.db.prepare(`
        INSERT INTO sessions (
          id, engine, native_id, alias, role, repo_key, repo_root, team_name,
          paired_with, focus, pid, status, created_at, last_seen_at, banner_injected
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        engine,
        nativeId || null,
        alias ? String(alias).trim() : null,
        role ? String(role).trim() : null,
        repo.repoKey,
        repo.repoRoot,
        resolvedTeam,
        focus ? String(focus).trim() : null,
        pid || null,
        status || 'active',
        now,
        now,
        markBannerInjected ? 1 : 0,
      );
    }

    this.prepareRepoDirs(repo.repoRoot);
    return this.getSession(id);
  }

  /** Mantém na lista do time uma sessão que está parada, mas escutando. */
  touchSession(sessionId) {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(Date.now(), sessionId);
  }

  getSession(sessionId) {
    if (!sessionId) return null;
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) || null;
  }

  findSessionByAliasOrId(repoKey, identifier) {
    if (!identifier) return null;
    const exact = this.db.prepare(
      'SELECT * FROM sessions WHERE repo_key = ? AND id = ?',
    ).get(repoKey, identifier);
    if (exact) return exact;

    return this.db.prepare(
      'SELECT * FROM sessions WHERE repo_key = ? AND LOWER(alias) = LOWER(?) ORDER BY last_seen_at DESC LIMIT 1',
    ).get(repoKey, identifier) || null;
  }

  listSessions(repoKey, { activeOnly = true, ttlMs = ACTIVE_SESSION_TTL_MS } = {}) {
    if (activeOnly) {
      const cutoff = Date.now() - ttlMs;
      return this.db.prepare(
        'SELECT * FROM sessions WHERE repo_key = ? AND last_seen_at >= ? ORDER BY last_seen_at DESC',
      ).all(repoKey, cutoff);
    }
    return this.db.prepare(
      'SELECT * FROM sessions WHERE repo_key = ? ORDER BY last_seen_at DESC',
    ).all(repoKey);
  }

  listAllActiveSessions({ ttlMs = ACTIVE_SESSION_TTL_MS } = {}) {
    const cutoff = Date.now() - ttlMs;
    return this.db.prepare(
      'SELECT * FROM sessions WHERE last_seen_at >= ? ORDER BY last_seen_at DESC',
    ).all(cutoff);
  }

  listAllRepos() {
    return this.db.prepare(`
      SELECT
        repo_key,
        repo_root,
        COALESCE(MAX(team_name), repo_key) AS team_name,
        COUNT(*) AS session_count,
        MAX(last_seen_at) AS last_seen_at
      FROM sessions
      GROUP BY repo_key, repo_root
      ORDER BY last_seen_at DESC
    `).all();
  }

  /**
   * Aggregate active teams (repositories) across the entire machine.
   */
  listTeams({ ttlMs = ACTIVE_SESSION_TTL_MS } = {}) {
    const cutoff = Date.now() - ttlMs;
    const sessions = this.db.prepare(
      'SELECT * FROM sessions WHERE last_seen_at >= ? ORDER BY last_seen_at DESC',
    ).all(cutoff);
    const profiles = this.listResourceProfiles();
    const profileMap = new Map(profiles.map((p) => [p.session_id, p]));
    const reservations = this.listReservations({ activeOnly: true });

    const byRepo = new Map();
    for (const s of sessions) {
      if (!byRepo.has(s.repo_key)) {
        byRepo.set(s.repo_key, {
          repo_key: s.repo_key,
          repo_root: s.repo_root,
          team_name: s.team_name || deriveTeamName(s.repo_key),
          sessions: [],
          profiles: [],
          reservations: [],
          last_seen_at: s.last_seen_at,
        });
      }
      const entry = byRepo.get(s.repo_key);
      if (s.team_name) entry.team_name = s.team_name;
      if (s.last_seen_at > entry.last_seen_at) entry.last_seen_at = s.last_seen_at;
      entry.sessions.push(s);
      const prof = profileMap.get(s.id);
      if (prof) entry.profiles.push(prof);
    }

    for (const r of reservations) {
      const entry = byRepo.get(r.repo_key);
      if (entry) entry.reservations.push(r);
    }

    return [...byRepo.values()].sort((a, b) => b.last_seen_at - a.last_seen_at);
  }

  getLatestSessionForEngine(repoKey, engine) {
    const cutoff = Date.now() - ACTIVE_SESSION_TTL_MS;
    return this.db.prepare(
      'SELECT * FROM sessions WHERE repo_key = ? AND engine = ? AND last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 1',
    ).get(repoKey, engine, cutoff) || null;
  }

  pairSessions(repoKey, sessionId, targetIdentifier) {
    const self = this.findSessionByAliasOrId(repoKey, sessionId);
    if (!self) {
      throw new Error(`Session "${sessionId}" not found in repo ${repoKey}.`);
    }
    const target = this.findSessionByAliasOrId(repoKey, targetIdentifier);
    if (!target) {
      const peers = this.listSessions(repoKey).filter((s) => s.id !== self.id);
      throw new Error(
        `Target peer "${targetIdentifier}" not found in repo ${repoKey}. Active peers: ${peers.map((p) => `${p.id}(${p.engine})`).join(', ') || 'none'}.`,
      );
    }
    if (self.id === target.id) {
      throw new Error('Cannot pair a session with itself.');
    }

    this.db.prepare('UPDATE sessions SET paired_with = NULL WHERE repo_key = ? AND paired_with IN (?, ?)')
      .run(repoKey, self.id, target.id);
    this.db.prepare('UPDATE sessions SET paired_with = ? WHERE id = ?').run(target.id, self.id);
    this.db.prepare('UPDATE sessions SET paired_with = ? WHERE id = ?').run(self.id, target.id);

    return {
      self: this.getSession(self.id),
      paired: this.getSession(target.id),
    };
  }

  /**
   * Resolve team match by team_name, exact repo_key, or repo_key slug prefix.
   */
  _findTeamSessions(teamSpec) {
    const clean = String(teamSpec || '').trim().toLowerCase();
    if (!clean) return [];
    const active = this.listAllActiveSessions();
    return active.filter((s) => {
      const tName = (s.team_name || deriveTeamName(s.repo_key)).toLowerCase();
      return tName === clean
        || s.repo_key.toLowerCase() === clean
        || s.repo_key.toLowerCase().startsWith(`${clean}-`);
    });
  }

  /**
   * Resolve recipients supporting 3 explicit scopes:
   *  - `team` (default, intra-repo isolated)
   *  - `cross-team` (targeted to one specific other team or cross-repo session)
   *  - `open-team` (machine-wide broadcast to all active teams)
   */
  resolveRecipients(repoKey, fromSession, toSpec, { scope = null, targetTeam = null } = {}) {
    const raw = (toSpec || '').trim();
    const lower = raw.toLowerCase();
    const requestedScope = scope ? String(scope).trim().toLowerCase() : null;

    // 1. OPEN-TEAM (all active sessions across ALL teams on the machine)
    if (requestedScope === 'open-team' || lower === 'open-team' || lower === 'all-teams' || lower === 'broadcast:global') {
      const allOthers = this.listAllActiveSessions().filter((s) => s.id !== fromSession.id);
      return { targets: allOthers, broadcast: true, scope: 'open-team' };
    }

    // 2. CROSS-TEAM (one specific team or explicit session in another repo)
    if (requestedScope === 'cross-team' || targetTeam || lower.startsWith('team:')) {
      let teamPart = targetTeam ? String(targetTeam).trim() : '';
      let memberFilter = '';

      if (lower.startsWith('team:')) {
        const rest = raw.slice(5).trim();
        const slash = rest.indexOf('/');
        if (slash !== -1) {
          teamPart = rest.slice(0, slash).trim();
          memberFilter = rest.slice(slash + 1).trim();
        } else {
          teamPart = rest;
        }
      } else if (raw && !['paired', 'peer', 'auto', 'broadcast', 'all', '*'].includes(lower)) {
        // Direct session_id anywhere on machine?
        const directGlobal = this.getSession(raw);
        if (directGlobal && (!teamPart || directGlobal.team_name?.toLowerCase() === teamPart.toLowerCase() || directGlobal.repo_key === teamPart)) {
          return {
            targets: [directGlobal],
            broadcast: false,
            scope: directGlobal.repo_key === repoKey ? 'team' : 'cross-team',
          };
        }
        if (teamPart) {
          memberFilter = raw;
        } else {
          teamPart = raw;
        }
      }

      if (!teamPart) {
        throw new Error('CROSS_TEAM_MISSING_TARGET: Specify target_team or to: "team:<name>".');
      }

      let candidates = this._findTeamSessions(teamPart).filter((s) => s.id !== fromSession.id);
      if (memberFilter && !['all', 'broadcast', '*'].includes(memberFilter.toLowerCase())) {
        const mf = memberFilter.toLowerCase();
        const narrowed = candidates.filter(
          (s) => s.id.toLowerCase() === mf
            || (s.alias || '').toLowerCase() === mf
            || (s.role || '').toLowerCase() === mf
            || s.engine.toLowerCase() === mf,
        );
        if (narrowed.length > 0) {
          candidates = narrowed;
        } else {
          throw new Error(
            `CROSS_TEAM_MEMBER_NOT_FOUND: No session matching "${memberFilter}" in team "${teamPart}". Members: ${candidates.map(formatPeerShort).join(', ') || 'none'}.`,
          );
        }
      }

      if (candidates.length === 0) {
        const err = new Error(`TEAM_NOT_FOUND: No active sessions for team "${teamPart}". Call bridge_status({ scope: "machine" }) to list teams.`);
        err.code = 'TEAM_NOT_FOUND';
        throw err;
      }

      return { targets: candidates, broadcast: candidates.length > 1, scope: 'cross-team' };
    }

    // 3. INTRA-TEAM (default — 100% isolated by repoKey)
    const active = this.listSessions(repoKey);
    const others = active.filter((s) => s.id !== fromSession.id);

    if (lower === 'broadcast' || lower === 'all' || lower === '*') {
      return { targets: others, broadcast: true, scope: 'team' };
    }

    // Exact ID or alias inside same repo first; if absent, allow direct cross-team session ID lookup
    if (raw && !['paired', 'peer', 'auto', 'antigravity', 'agy', 'claude', 'cc', 'codex', 'cdx'].includes(lower)) {
      const found = this.findSessionByAliasOrId(repoKey, raw);
      if (found) return { targets: [found], broadcast: false, scope: 'team' };

      const crossSession = this.getSession(raw);
      if (crossSession && crossSession.id !== fromSession.id) {
        return { targets: [crossSession], broadcast: false, scope: 'cross-team' };
      }

      throw new Error(
        `PEER_NOT_FOUND: No session "${raw}" in repo ${repoKey}. Active peers: ${others.map((p) => formatPeerShort(p)).join(', ') || 'none'}.`,
      );
    }

    // Explicit paired link first
    if (!raw || lower === 'paired' || lower === 'peer' || lower === 'auto') {
      if (fromSession.paired_with) {
        const paired = this.getSession(fromSession.paired_with);
        if (paired && paired.repo_key === repoKey) {
          return { targets: [paired], broadcast: false, scope: 'team' };
        }
      }
    }

    // Filter by target engine
    let targetEngine = null;
    if (lower === 'antigravity' || lower === 'agy') targetEngine = 'antigravity';
    else if (lower === 'claude' || lower === 'cc') targetEngine = 'claude';
    else if (lower === 'codex' || lower === 'cdx') targetEngine = 'codex';
    else if (fromSession.engine === 'antigravity') targetEngine = 'claude';
    else if (fromSession.engine === 'claude') targetEngine = 'antigravity';

    let candidates = targetEngine
      ? others.filter((s) => s.engine === targetEngine)
      : others;

    if (candidates.length === 0 && !['antigravity', 'agy', 'claude', 'cc', 'codex', 'cdx'].includes(lower)) {
      candidates = others;
    }

    if (candidates.length === 1) {
      return { targets: [candidates[0]], broadcast: false, autoMatched: true, scope: 'team' };
    }

    if (candidates.length > 1) {
      const list = candidates.map((p) => formatPeerShort(p)).join(', ');
      const err = new Error(
        `AMBIGUOUS_PEER: ${candidates.length} active candidate sessions in this repo: ${list}. Call bridge_status({ pair_with: "<session_id>" }) or specify "to": "<session_id>".`,
      );
      err.code = 'AMBIGUOUS_PEER';
      err.candidates = candidates;
      throw err;
    }

    const err = new Error(
      `NO_PEER: No active ${targetEngine || 'peer'} session found in repo ${repoKey}. Start the partner session or call bridge_status() first.`,
    );
    err.code = 'NO_PEER';
    throw err;
  }

  // ---------------------------------------------------------------------------
  // Messaging (Team / Cross-Team / Open-Team)
  // ---------------------------------------------------------------------------

  sendMessage({
    repoPath,
    fromSessionId,
    fromEngine,
    to,
    scope = null,
    targetTeam = null,
    type = 'STATUS',
    priority = 'normal',
    summary,
    action = '',
    refs = [],
    body = '',
    replyTo = null,
    taskId = null,
    maxInlineChars,
  }) {
    const repo = resolveRepoInfo(repoPath || process.cwd());
    let sender = fromSessionId ? this.getSession(fromSessionId) : null;
    if (!sender) {
      // System/user pseudo-sender (e.g. "system-scheduler" or "user-owner")
      if (fromSessionId && (fromSessionId.startsWith('system-') || fromSessionId.startsWith('user-'))) {
        sender = {
          id: fromSessionId,
          engine: fromEngine || 'cli',
          role: fromSessionId.startsWith('user-') ? 'owner' : 'scheduler',
          repo_key: GLOBAL_REPO_KEY,
          repo_root: repo.repoRoot,
          team_name: fromSessionId.startsWith('user-') ? 'user' : 'machine',
          paired_with: null,
        };
      } else {
        sender = this.registerSession({
          sessionId: fromSessionId,
          engine: fromEngine || 'cli',
          repoPath: repo.repoRoot,
        });
      }
    } else {
      this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(Date.now(), sender.id);
    }

    const resolved = this.resolveRecipients(repo.repoKey, sender, to, { scope, targetTeam });
    const finalScope = resolved.scope || 'team';
    const cleanType = sanitizeMsgType(type);
    const cleanPriority = sanitizePriority(priority);
    const fromTeam = sender.team_name || deriveTeamName(sender.repo_key);
    const now = Date.now();
    const results = [];

    for (const target of resolved.targets) {
      const msgId = generateId('m');
      const artifactRoot = target.repo_root || repo.repoRoot;
      const payload = preparePayload({
        msgId,
        repoRoot: artifactRoot,
        summary,
        action,
        refs,
        body,
        maxInlineChars,
      });

      const toTeam = target.team_name || deriveTeamName(target.repo_key);
      const draftMsg = {
        id: msgId,
        scope: finalScope,
        from_session: sender.id,
        from_team: fromTeam,
        from_engine: sender.engine,
        from_role: sender.role,
        to_session: target.id,
        to_team: toTeam,
        reply_to: replyTo || null,
        task_id: taskId || null,
        type: cleanType,
        priority: cleanPriority,
        summary: payload.summary,
        action: payload.action,
        refs: payload.refs,
        body_inline: payload.bodyInline,
      };
      const compactText = formatCompactMessage(draftMsg);
      const metrics = computeWireMetrics(payload.rawBytes, compactText);

      this.db.prepare(`
        INSERT INTO messages (
          id, repo_key, scope, from_session, from_team, to_session, to_team, reply_to, task_id,
          type, priority, summary, action, refs_json, body_inline,
          artifact_path, raw_bytes, wire_bytes, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(
        msgId,
        target.repo_key,
        finalScope,
        sender.id,
        fromTeam,
        target.id,
        toTeam,
        replyTo || null,
        taskId || null,
        cleanType,
        cleanPriority,
        payload.summary,
        payload.action || null,
        JSON.stringify(payload.refs),
        payload.bodyInline || null,
        payload.artifactPath,
        metrics.rawBytes,
        metrics.wireBytes,
        now,
      );

      this.syncWakeSignal(target.repo_root || repo.repoRoot, target.id);

      results.push({
        msg_id: msgId,
        repo_key: target.repo_key,
        scope: finalScope,
        from_session: sender.id,
        from_team: fromTeam,
        to_session: target.id,
        to_team: toTeam,
        reply_to: replyTo || null,
        task_id: taskId || null,
        type: cleanType,
        priority: cleanPriority,
        summary: payload.summary,
        artifact_path: payload.artifactPath,
        artifact_bytes: payload.artifactBytes,
        raw_bytes: metrics.rawBytes,
        wire_bytes: metrics.wireBytes,
        wire_tokens_est: metrics.wireTokensEst,
        tokens_saved_est: metrics.tokensSavedEst,
        compact: compactText,
        created_at: now,
      });
    }

    if (results.length > 0) {
      try {
        evaluateNotificationRules(this, { ...results[0], action: payload0Action(action), refs: normalizeRefs(refs) });
      } catch {
        // notification rules must never break messaging
      }
    }
    return resolved.broadcast ? { broadcast: true, scope: finalScope, sent: results } : results[0];
  }

  consumePendingMessages(sessionId, { limit = 20, repoRoot = null } = {}) {
    const session = this.getSession(sessionId);
    const effectiveRepoRoot = repoRoot || session?.repo_root || null;

    const rows = this.db.prepare(`
      SELECT m.*, s.engine AS from_engine, s.role AS from_role, s.alias AS from_alias
      FROM messages m
      LEFT JOIN sessions s ON s.id = m.from_session
      WHERE m.to_session = ? AND m.status = 'pending'
      ORDER BY
        CASE m.priority
          WHEN 'urgent' THEN 0
          WHEN 'high' THEN 1
          WHEN 'normal' THEN 2
          ELSE 3
        END ASC,
        m.created_at ASC
      LIMIT ?
    `).all(sessionId, limit);
    let mine = rows;

    if (rows.length > 0) {
      const now = Date.now();
      const stmt = this.db.prepare(
        "UPDATE messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'",
      );
      // Outro processo (hook ou escuta) pode ter lido as mesmas linhas: só entrega quem marcou.
      mine = rows.filter((r) => stmt.run(now, r.id).changes > 0);
    }

    if (effectiveRepoRoot) {
      this.syncWakeSignal(effectiveRepoRoot, sessionId);
    }

    return mine;
  }

  countPendingMessages(sessionId) {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM messages WHERE to_session = ? AND status = 'pending'",
    ).get(sessionId);
    return row ? row.cnt : 0;
  }

  /** Pendentes que pedem ação: os WAKE_TYPES, `action` preenchido e respostas a algo que a sessão enviou. */
  countWakeableMessages(sessionId) {
    return this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM messages m WHERE m.to_session = ? AND m.status = 'pending' AND (
        m.type IN (${WAKE_TYPES.map(() => '?').join(', ')})
        OR (m.type <> 'ACK' AND (
          TRIM(COALESCE(m.action, ''), ' ' || CHAR(9, 10, 13)) <> ''
          OR EXISTS (SELECT 1 FROM messages o WHERE o.id = m.reply_to AND o.from_session = m.to_session)
        ))
      )`,
    ).get(sessionId, ...WAKE_TYPES).cnt;
  }

  findReply(replyToMsgId, toSessionId) {
    return this.db.prepare(`
      SELECT m.*, s.engine AS from_engine, s.role AS from_role, s.alias AS from_alias
      FROM messages m
      LEFT JOIN sessions s ON s.id = m.from_session
      WHERE m.reply_to = ? AND m.to_session = ?
      ORDER BY m.created_at ASC
      LIMIT 1
    `).get(replyToMsgId, toSessionId) || null;
  }

  markMessageDelivered(msgId, repoRoot = null) {
    const msg = this.db.prepare('SELECT id, to_session, status FROM messages WHERE id = ?').get(msgId);
    if (!msg) return;
    if (msg.status === 'pending') {
      this.db.prepare("UPDATE messages SET status = 'delivered', delivered_at = ? WHERE id = ?")
        .run(Date.now(), msgId);
    }
    const target = this.getSession(msg.to_session);
    const effectiveRoot = repoRoot || target?.repo_root;
    if (effectiveRoot) {
      this.syncWakeSignal(effectiveRoot, msg.to_session);
    }
  }

  listMessages(repoKey, { sessionId = null, limit = 50, crossTeamOnly = false } = {}) {
    if (crossTeamOnly) {
      return this.db.prepare(`
        SELECT m.*, s.engine AS from_engine, s.role AS from_role, s.alias AS from_alias
        FROM messages m
        LEFT JOIN sessions s ON s.id = m.from_session
        WHERE m.scope IN ('cross-team', 'open-team')
        ORDER BY m.created_at DESC
        LIMIT ?
      `).all(limit);
    }
    if (sessionId) {
      return this.db.prepare(`
        SELECT m.*, s.engine AS from_engine, s.role AS from_role, s.alias AS from_alias
        FROM messages m
        LEFT JOIN sessions s ON s.id = m.from_session
        WHERE (m.repo_key = ? OR m.from_session = ? OR m.to_session = ?)
          AND (m.to_session = ? OR m.from_session = ?)
        ORDER BY m.created_at DESC
        LIMIT ?
      `).all(repoKey, sessionId, sessionId, sessionId, sessionId, limit);
    }
    return this.db.prepare(`
      SELECT m.*, s.engine AS from_engine, s.role AS from_role, s.alias AS from_alias
      FROM messages m
      LEFT JOIN sessions s ON s.id = m.from_session
      WHERE m.repo_key = ?
      ORDER BY m.created_at DESC
      LIMIT ?
    `).all(repoKey, limit);
  }

  syncWakeSignal(repoRoot, sessionId) {
    if (!repoRoot || !sessionId) return;
    const wakeFile = getWakeFilePath(repoRoot, sessionId);
    const pending = this.db.prepare(`
      SELECT id, from_session, type, priority, summary, created_at
      FROM messages
      WHERE to_session = ? AND status = 'pending'
      ORDER BY created_at DESC
      LIMIT 5
    `).all(sessionId);

    if (pending.length === 0) {
      try {
        if (fs.existsSync(wakeFile)) {
          fs.unlinkSync(wakeFile);
        }
      } catch { /* ignore */ }
      return;
    }

    try {
      this.prepareRepoDirs(repoRoot);
      const countRow = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM messages WHERE to_session = ? AND status = 'pending'",
      ).get(sessionId);
      writeJsonAtomic(wakeFile, {
        session_id: sessionId,
        count: countRow ? countRow.cnt : pending.length,
        wakeable: this.countWakeableMessages(sessionId),
        latest_id: pending[0].id,
        latest_type: pending[0].type,
        latest_priority: pending[0].priority,
        latest_summary: pending[0].summary,
        updated_at: Date.now(),
      });
    } catch { /* non-fatal */ }
  }

  // ---------------------------------------------------------------------------
  // Global Machine Resource Scheduler (`__machine__`)
  // ---------------------------------------------------------------------------

  setResourceProfile({ sessionId, repoPath = null, gpuReq = '0', ramMb = 0, cpuCores = 0, netPct = 0, notes = '' }) {
    const session = this.getSession(sessionId);
    const repo = session ? { repoKey: session.repo_key, repoRoot: session.repo_root } : resolveRepoInfo(repoPath || process.cwd());
    const teamName = session?.team_name || deriveTeamName(repo.repoKey);
    const cleanGpu = ['0', '1', '2', '1_or_2'].includes(String(gpuReq)) ? String(gpuReq) : '0';
    const now = Date.now();

    this.db.prepare(`
      INSERT INTO resource_profiles (session_id, repo_key, team_name, gpu_req, ram_mb, cpu_cores, net_pct, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        repo_key = excluded.repo_key,
        team_name = excluded.team_name,
        gpu_req = excluded.gpu_req,
        ram_mb = excluded.ram_mb,
        cpu_cores = excluded.cpu_cores,
        net_pct = excluded.net_pct,
        notes = excluded.notes,
        updated_at = excluded.updated_at
    `).run(sessionId, repo.repoKey, teamName, cleanGpu, Number(ramMb) || 0, Number(cpuCores) || 0, Number(netPct) || 0, String(notes || ''), now);

    return this.db.prepare('SELECT * FROM resource_profiles WHERE session_id = ?').get(sessionId);
  }

  listResourceProfiles() {
    return this.db.prepare('SELECT * FROM resource_profiles ORDER BY updated_at DESC').all();
  }

  listReservations({ activeOnly = false, includeCompleted = false } = {}) {
    this.advanceUserReservations();
    if (activeOnly || !includeCompleted) {
      return this.db.prepare(
        `SELECT * FROM resource_reservations WHERE status IN (${ACTIVE_RESERVATION_STATUSES.map((st) => `'${st}'`).join(', ')}) ORDER BY start_at ASC, created_at ASC`,
      ).all();
    }
    return this.db.prepare(
      'SELECT * FROM resource_reservations ORDER BY start_at DESC LIMIT 100',
    ).all();
  }

  getReservation(id) {
    return this.db.prepare('SELECT * FROM resource_reservations WHERE id = ?').get(id) || null;
  }

  _notifyReservationEvent({ toSessionId, type, priority = 'high', summary, action = '', body = '', taskId = null }) {
    try {
      const target = this.getSession(toSessionId);
      if (!target) return null;
      return this.sendMessage({
        repoPath: target.repo_root,
        fromSessionId: 'system-scheduler',
        fromEngine: 'cli',
        to: target.id,
        scope: 'cross-team',
        type,
        priority,
        summary,
        action,
        body,
        taskId,
      });
    } catch {
      return null;
    }
  }

  /**
   * Create a machine resource reservation (agent or high-priority user).
   * Supports gap-packing (`startAt: "auto"`), elastic `1_or_2` GPU selection,
   * additive RAM/CPU/Net capacity checks, and automatic User Priority ripple preemption.
   */
  reserveResources({
    sessionId,
    repoPath = null,
    ownerType = 'agent',
    preset = null,
    resources = [],
    gpuReq = null,
    singleGpuEstMin = 0,
    startAt = 'auto',
    durationMin = 60,
    reason = '',
    caps = null,
    nowMs = Date.now(),
  }) {
    const machineCaps = caps || getDefaultMachineCaps();
    const isUser = ownerType === 'user';
    const session = (!isUser && sessionId) ? this.getSession(sessionId) : null;
    const repo = session
      ? { repoKey: session.repo_key, repoRoot: session.repo_root }
      : isUser
        ? { repoKey: GLOBAL_REPO_KEY, repoRoot: process.cwd() }
        : resolveRepoInfo(repoPath || process.cwd());
    const teamName = isUser ? 'USUÁRIO' : (session?.team_name || deriveTeamName(repo.repoKey));
    const effectiveSessionId = isUser ? 'user-owner' : (sessionId || 'cli-user');
    const durationMs = Math.max(60000, Math.round((Number(durationMin) || 60) * 60000));
    const parsedStart = parseTimeInput(startAt, nowMs);
    const activeReservations = this.listReservations({ activeOnly: true });

    let finalRequests = [];
    if (isUser && preset && preset !== 'custom') {
      finalRequests = buildUserPresetRequests(preset, machineCaps);
    } else {
      const parsed = parseResourceSpecs(resources, machineCaps);
      finalRequests = parsed.fixed;
      if (!isUser && finalRequests.some((r) => r.resource === USER_RESOURCE)) {
        const err = new Error('USER_RESOURCE_VIA_BRIDGE_USER: the user\'s time is requested with bridge_user({ op: "reserve" }) so they can confirm it; it cannot be reserved with bridge_resource.');
        err.code = 'USER_RESOURCE_VIA_BRIDGE_USER';
        throw err;
      }

      if (parsed.hasElasticGpu || (finalRequests.length === 0 && gpuReq && gpuReq !== '0')) {
        const effGpuReq = gpuReq || '1_or_2';
        const profiles = this.listResourceProfiles();
        const gpuCount = resolveElasticGpuCount({
          gpuReq: effGpuReq,
          singleGpuEstMin,
          callerSessionId: effectiveSessionId,
          callerRepoKey: repo.repoKey,
          profiles,
          activeReservations,
          machineGpuCount: machineCaps.gpuCount,
        });

        const earliest = parsedStart !== null ? parsedStart : nowMs;
        const picked = pickEarliestGpuCombination({
          count: gpuCount,
          fixedRequests: finalRequests,
          earliestStartMs: earliest,
          durationMs,
          existingReservations: activeReservations,
          caps: machineCaps,
        });
        finalRequests = picked.requests;
      }
    }

    if (finalRequests.length === 0) {
      throw new Error('EMPTY_RESOURCES: Provide at least one resource (e.g. ["gpu:auto"], ["gpu:0"], ["ram:8GB"]).');
    }

    let finalStart = parsedStart;
    let finalEnd = finalStart !== null ? finalStart + durationMs : null;
    const notifications = [];
    let shifted = [];

    if (isUser) {
      finalStart = parsedStart !== null ? parsedStart : nowMs;
      finalEnd = finalStart + durationMs;
    } else if (finalStart === null) {
      const slot = findEarliestSlot({
        requests: finalRequests,
        earliestStartMs: nowMs,
        durationMs,
        existingReservations: activeReservations,
        caps: machineCaps,
      });
      finalStart = slot.startAt;
      finalEnd = slot.endAt;
    } else {
      const check = checkWindowCapacity({
        requests: finalRequests,
        startAt: finalStart,
        endAt: finalEnd,
        existingReservations: activeReservations,
        caps: machineCaps,
      });
      if (!check.ok) {
        const err = new Error(
          `RESOURCE_CONFLICT: ${check.conflicts.map((c) => `${c.resource} (${c.used}+${c.requested}>${c.capacity}, held by ${c.holders.join(',')})`).join('; ')}`,
        );
        err.code = 'RESOURCE_CONFLICT';
        err.conflicts = check.conflicts;
        throw err;
      }
    }

    const resId = generateId(isUser ? 'usr' : 'r');
    const envHint = buildCudaEnvHint(finalRequests);
    const initialStatus = isUser && finalStart <= nowMs ? 'in_use' : 'scheduled';

    this.db.prepare(`
      INSERT INTO resource_reservations (
        id, owner_type, priority_level, session_id, repo_key, repo_root, team_name,
        resources_json, status, start_at, end_at, duration_ms, reason, env_hint,
        challenged_at, notified_start_soon, notified_end_soon, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)
    `).run(
      resId,
      isUser ? 'user' : 'agent',
      isUser ? USER_PRIORITY_LEVEL : AGENT_PRIORITY_LEVEL,
      effectiveSessionId,
      repo.repoKey,
      repo.repoRoot,
      teamName,
      JSON.stringify(finalRequests),
      initialStatus,
      finalStart,
      finalEnd,
      durationMs,
      String(reason || '').trim(),
      envHint,
      nowMs,
      nowMs,
    );

    const created = this.getReservation(resId);

    // User Priority preemption: cascade scheduled turns & urgently alert overlapping in_use agents (never kill processes!)
    if (isUser) {
      const resLabel = formatResourcesShort(finalRequests);
      for (const r of activeReservations) {
        if (r.status === 'in_use' && r.owner_type !== 'user' && !reservationHoldsUser(r) && r.start_at < finalEnd && r.end_at > finalStart) {
          const overlapReqs = parseReservationResources(r).filter((x) => finalRequests.some((u) => u.resource === x.resource));
          if (overlapReqs.length > 0) {
            const msg = this._notifyReservationEvent({
              toSessionId: r.session_id,
              type: 'USER_PREEMPTION',
              priority: 'urgent',
              summary: `USUÁRIO reservou ${resLabel} (${formatLocalShort(finalStart)}-${formatLocalShort(finalEnd)}): ${reason || 'uso pessoal'}`,
              action: `Salve seu progresso e libere a reserva #${r.id} com bridge_resource({ op: "release", reservation_id: "${r.id}" }).`,
            });
            if (msg) notifications.push(msg);
          }
        }
      }

      shifted = computeCascadeShifts({ anchor: created, allReservations: activeReservations, caps: machineCaps });
      for (const s of shifted) {
        this.db.prepare('UPDATE resource_reservations SET start_at = ?, end_at = ?, notified_start_soon = 0, updated_at = ? WHERE id = ?')
          .run(s.newStart, s.newEnd, nowMs, s.reservation.id);
        if (reservationHoldsUser(s.reservation) && s.reservation.owner_type !== 'user') {
          reopenUserReservationRequest(this, s.reservation.id, nowMs);
        }
        const msg = this._notifyReservationEvent({
          toSessionId: s.reservation.session_id,
          type: 'RESOURCE_DELAYED',
          priority: 'high',
          summary: `Reserva #${s.reservation.id} adiada por prioridade do USUÁRIO: ${formatLocalShort(s.newStart)}-${formatLocalShort(s.newEnd)}`,
          action: 'Atualize seu cronômetro de início para o novo horário.',
        });
        if (msg) notifications.push(msg);
      }
    }

    return {
      reservation: created,
      resources: finalRequests,
      resources_label: formatResourcesShort(finalRequests),
      env_hint: envHint,
      shifted,
      notifications,
    };
  }

  /**
   * Activate a scheduled reservation (`in_use`), snapping start_at to now if early/late.
   */
  activateReservation({ reservationId, sessionId, caps = null, nowMs = Date.now() }) {
    const res = this.getReservation(reservationId);
    if (!res) throw new Error(`Reservation "${reservationId}" not found.`);
    if (res.owner_type === 'agent' && reservationHoldsUser(res)) throw userResourceReadonly(res);
    if (res.owner_type !== 'user' && sessionId && res.session_id !== sessionId) {
      throw new Error(`PERMISSION_DENIED: Reservation #${reservationId} belongs to ${res.session_id}.`);
    }
    const machineCaps = caps || getDefaultMachineCaps();
    const reqs = parseReservationResources(res);
    const active = this.listReservations({ activeOnly: true }).filter((r) => r.id !== reservationId);

    // Handoff check: are all required resources clear RIGHT NOW?
    const newEnd = nowMs + res.duration_ms;
    const immediateCheck = checkWindowCapacity({
      requests: reqs,
      startAt: nowMs,
      endAt: Math.min(newEnd, nowMs + 60000),
      existingReservations: active,
      caps: machineCaps,
    });
    if (!immediateCheck.ok) {
      const err = new Error(`NOT_READY: Resources still busy right now: ${immediateCheck.conflicts.map((c) => `${c.resource}@${c.holders.join(',')}`).join(', ')}`);
      err.code = 'NOT_READY';
      throw err;
    }

    const updatedAnchor = { ...res, status: 'in_use', start_at: nowMs, end_at: newEnd };
    // Prevent encroaching into a User reservation
    const userConflict = active.find(
      (u) => u.owner_type === 'user' && u.start_at < newEnd && u.end_at > nowMs
        && parseReservationResources(u).some((ur) => reqs.some((rr) => rr.resource === ur.resource)),
    );
    if (res.owner_type !== 'user' && userConflict) {
      updatedAnchor.end_at = Math.min(newEnd, userConflict.start_at);
    }

    this.db.prepare("UPDATE resource_reservations SET status = 'in_use', start_at = ?, end_at = ?, challenged_at = NULL, updated_at = ? WHERE id = ?")
      .run(updatedAnchor.start_at, updatedAnchor.end_at, nowMs, reservationId);

    const shifted = computeCascadeShifts({ anchor: updatedAnchor, allReservations: active, caps: machineCaps });
    const notifications = [];
    for (const s of shifted) {
      this.db.prepare('UPDATE resource_reservations SET start_at = ?, end_at = ?, updated_at = ? WHERE id = ?')
        .run(s.newStart, s.newEnd, nowMs, s.reservation.id);
      const msg = this._notifyReservationEvent({
        toSessionId: s.reservation.session_id,
        type: 'RESOURCE_DELAYED',
        priority: 'high',
        summary: `Reserva #${s.reservation.id} ajustada para ${formatLocalShort(s.newStart)}-${formatLocalShort(s.newEnd)}`,
        action: 'Verifique a nova janela com bridge_resource({ op: "schedule" }).',
      });
      if (msg) notifications.push(msg);
    }

    return { reservation: this.getReservation(reservationId), shifted, notifications };
  }

  /**
   * Release (`completed`) or cancel (`cancelled`) a reservation and automatically
   * notify the next session waiting on EACH released resource (handling multi-GPU handoff!).
   */
  releaseReservation({ reservationId, status = 'completed', sessionId = null, force = false, caps = null, nowMs = Date.now() }) {
    const res = this.getReservation(reservationId);
    if (!res) throw new Error(`Reservation "${reservationId}" not found.`);
    if (!force && res.owner_type === 'agent' && reservationHoldsUser(res)) throw userResourceReadonly(res);
    if (!force && res.owner_type !== 'user' && sessionId && res.session_id !== sessionId) {
      throw new Error(`PERMISSION_DENIED: Reservation #${reservationId} belongs to ${res.session_id}.`);
    }

    const finalStatus = status === 'cancelled' ? 'cancelled' : status === 'reclaimed' ? 'reclaimed' : 'completed';
    this.db.prepare('UPDATE resource_reservations SET status = ?, updated_at = ? WHERE id = ?')
      .run(finalStatus, nowMs, reservationId);

    const machineCaps = caps || getDefaultMachineCaps();
    const releasedReqs = parseReservationResources(res);
    const remaining = this.listReservations({ activeOnly: true });
    const handoffs = [];
    const notifiedSessions = new Set();

    for (const rel of releasedReqs) {
      const next = remaining.find(
        (r) => r.status === 'scheduled'
          && r.id !== res.id
          // attention slots start at their time (or when the user moves them), never by early activation
          && !(r.owner_type === 'agent' && reservationHoldsUser(r))
          && parseReservationResources(r).some((x) => x.resource === rel.resource),
      );
      if (!next || notifiedSessions.has(next.id)) continue;
      notifiedSessions.add(next.id);

      const nextReqs = parseReservationResources(next);
      const check = checkWindowCapacity({
        requests: nextReqs,
        startAt: nowMs,
        endAt: Math.min(next.end_at, nowMs + 60000),
        existingReservations: remaining.filter((x) => x.id !== next.id),
        caps: machineCaps,
      });

      const waitingOn = check.ok ? [] : check.conflicts.map((c) => `${c.resource}@${c.holders.join(',')}`);
      const verb = finalStatus === 'cancelled' ? 'cancelou' : finalStatus === 'reclaimed' ? 'teve recolhida' : 'liberou';
      const summary = check.ok
        ? `${res.team_name} ${verb} ${formatResourcesShort(releasedReqs)} — sua reserva #${next.id} pode INICIAR AGORA`
        : `${res.team_name} ${verb} ${rel.resource}, mas #${next.id} ainda aguarda: ${waitingOn.join(', ')}`;

      const msg = this._notifyReservationEvent({
        toSessionId: next.session_id,
        type: 'RESOURCE_HANDOFF',
        priority: check.ok ? 'high' : 'normal',
        summary,
        action: check.ok
          ? `Confirme e ative com bridge_resource({ op: "activate", reservation_id: "${next.id}" }).`
          : 'Aguarde o aviso de liberação dos demais recursos.',
      });

      handoffs.push({
        next_reservation_id: next.id,
        next_session_id: next.session_id,
        ready: check.ok,
        waiting_on: waitingOn,
        notified: Boolean(msg),
      });
    }

    return {
      reservation: this.getReservation(reservationId),
      handoffs,
    };
  }

  /**
   * Emergency ripple-extend. Blocked from encroaching into User Priority reservations!
   */
  extendReservation({ reservationId, extraMin, sessionId = null, caps = null, nowMs = Date.now() }) {
    const res = this.getReservation(reservationId);
    if (!res) throw new Error(`Reservation "${reservationId}" not found.`);
    if (res.owner_type === 'agent' && reservationHoldsUser(res)) throw userResourceReadonly(res);
    if (res.owner_type !== 'user' && sessionId && res.session_id !== sessionId) {
      throw new Error(`PERMISSION_DENIED: Reservation #${reservationId} belongs to ${res.session_id}.`);
    }

    const machineCaps = caps || getDefaultMachineCaps();
    const extraMs = Math.max(60000, Math.round((Number(extraMin) || 30) * 60000));
    const newEnd = Math.max(res.end_at, nowMs) + extraMs;
    const reqs = parseReservationResources(res);
    const active = this.listReservations({ activeOnly: true }).filter((r) => r.id !== reservationId);

    // Protect User Priority reservations from agent extensions
    if (res.owner_type !== 'user') {
      const userBarrier = active.find(
        (u) => u.owner_type === 'user'
          && u.start_at < newEnd
          && u.end_at > res.start_at
          && parseReservationResources(u).some((ur) => reqs.some((rr) => rr.resource === ur.resource)),
      );
      if (userBarrier) {
        const err = new Error(
          `USER_PRIORITY_CONFLICT: Cannot extend #${reservationId} into USUÁRIO reservation #${userBarrier.id} (${formatLocalShort(userBarrier.start_at)}-${formatLocalShort(userBarrier.end_at)}).`,
        );
        err.code = 'USER_PRIORITY_CONFLICT';
        throw err;
      }
    }

    const anchor = { ...res, end_at: newEnd, duration_ms: newEnd - res.start_at };
    this.db.prepare('UPDATE resource_reservations SET end_at = ?, duration_ms = ?, notified_end_soon = 0, updated_at = ? WHERE id = ?')
      .run(anchor.end_at, anchor.duration_ms, nowMs, reservationId);

    const shifted = computeCascadeShifts({ anchor, allReservations: active, caps: machineCaps });
    const notifications = [];
    for (const s of shifted) {
      this.db.prepare('UPDATE resource_reservations SET start_at = ?, end_at = ?, notified_start_soon = 0, updated_at = ? WHERE id = ?')
        .run(s.newStart, s.newEnd, nowMs, s.reservation.id);
      const msg = this._notifyReservationEvent({
        toSessionId: s.reservation.session_id,
        type: 'RESOURCE_DELAYED',
        priority: 'high',
        summary: `Atraso em #${reservationId}: sua reserva #${s.reservation.id} foi adiada para ${formatLocalShort(s.newStart)}-${formatLocalShort(s.newEnd)}`,
        action: 'Atualize seu cronômetro de início.',
      });
      if (msg) notifications.push(msg);
    }

    return { reservation: this.getReservation(reservationId), shifted, notifications };
  }

  /**
   * Two-phase sweep for abandoned agent reservations:
   *  - Phase 1: Challenge overdue scheduled (>15m) or expired in_use reservations.
   *  - Phase 2: Reclaim after 10m silence AND confirmed GPU idle (never kills processes!).
   */
  sweepAbandonedReservations({ hardwareSnapshot = null, caps = null, nowMs = Date.now(), challengeGraceMs = ABANDON_CHALLENGE_GRACE_MS } = {}) {
    const active = this.listReservations({ activeOnly: true });
    const challenged = [];
    const reclaimed = [];
    const gpuMap = new Map((hardwareSnapshot?.gpus || []).map((g) => [g.id, g]));

    for (const r of active) {
      if (r.owner_type === 'user' || reservationHoldsUser(r)) continue;
      const isOverdueStart = r.status === 'scheduled' && (nowMs - r.start_at) > ABANDON_START_GRACE_MS;
      const isExpiredEnd = r.status === 'in_use' && nowMs > r.end_at;
      if (!isOverdueStart && !isExpiredEnd) continue;

      if (!r.challenged_at) {
        this.db.prepare('UPDATE resource_reservations SET challenged_at = ?, updated_at = ? WHERE id = ?')
          .run(nowMs, nowMs, r.id);
        this._notifyReservationEvent({
          toSessionId: r.session_id,
          type: 'RESOURCE_CHALLENGE',
          priority: 'urgent',
          summary: `Reserva #${r.id} (${formatResourcesShort(parseReservationResources(r))}) está vencida/atrasada. Ainda vale?`,
          action: 'Responda ou estenda/libere em 10 minutos; se os recursos estiverem livres, será recolhida.',
        });
        challenged.push(r.id);
        continue;
      }

      if ((nowMs - r.challenged_at) >= challengeGraceMs) {
        const reqs = parseReservationResources(r);
        const allGpusIdle = reqs
          .filter((x) => x.kind === 'gpu')
          .every((x) => {
            const gpu = gpuMap.get(x.resource);
            return !gpu || isGpuIdleForSweep(gpu);
          });

        if (allGpusIdle) {
          this.releaseReservation({ reservationId: r.id, status: 'reclaimed', force: true, caps, nowMs });
          this._notifyReservationEvent({
            toSessionId: r.session_id,
            type: 'RESOURCE_CHALLENGE',
            priority: 'high',
            summary: `Reserva #${r.id} foi recolhida automaticamente (sem resposta + recursos ociosos).`,
          });
          reclaimed.push(r.id);
        }
      }
    }

    return { challenged, reclaimed };
  }

  /**
   * Countdown reminder check (invoked periodically by daemon).
   */
  checkReminders({ nowMs = Date.now() } = {}) {
    const active = this.listReservations({ activeOnly: true });
    const sent = [];

    for (const r of active) {
      if (r.owner_type === 'user' || reservationHoldsUser(r)) continue;
      if (r.status === 'scheduled' && !r.notified_start_soon && r.start_at > nowMs && (r.start_at - nowMs) <= START_REMINDER_LEAD_MS) {
        this.db.prepare('UPDATE resource_reservations SET notified_start_soon = 1 WHERE id = ?').run(r.id);
        this._notifyReservationEvent({
          toSessionId: r.session_id,
          type: 'RESOURCE_REMINDER',
          priority: 'high',
          summary: `Lembrete: sua reserva #${r.id} inicia em ${Math.max(1, Math.round((r.start_at - nowMs) / 60000))} min`,
          action: `Confirme com activate ou cancele #${r.id} se não precisar mais.`,
        });
        sent.push({ id: r.id, kind: 'start_soon' });
      }

      if (r.status === 'in_use' && !r.notified_end_soon && r.end_at > nowMs) {
        const lead = r.duration_ms < 2 * 3600000 ? END_REMINDER_SHORT_LEAD_MS : END_REMINDER_LONG_LEAD_MS;
        if ((r.end_at - nowMs) <= lead) {
          this.db.prepare('UPDATE resource_reservations SET notified_end_soon = 1 WHERE id = ?').run(r.id);
          this._notifyReservationEvent({
            toSessionId: r.session_id,
            type: 'RESOURCE_REMINDER',
            priority: 'high',
            summary: `Lembrete: sua reserva #${r.id} termina em ${Math.max(1, Math.round((r.end_at - nowMs) / 60000))} min`,
            action: 'Finalize/libere no tempo ou use extend se houver atraso.',
          });
          sent.push({ id: r.id, kind: 'end_soon' });
        }
      }
    }
    return sent;
  }

  exportScheduleMd(hardware = null) {
    return exportScheduleMarkdown({
      reservations: this.listReservations({ activeOnly: true }),
      profiles: this.listResourceProfiles(),
      hardware,
    });
  }

  // ---------------------------------------------------------------------------
  // Task State Machine
  // ---------------------------------------------------------------------------

  createTask({ repoKey, createdBy, title, spec = '', refs = [], assignTo = null, targetTeam = null, repoPath = null, autoNotify = true }) {
    const id = generateId('t');
    const now = Date.now();
    const cleanRefs = normalizeRefs(refs);
    // Resolve antes de gravar: destinatário inexistente é erro e não deixa tarefa órfã.
    const { assignee, broadcastTo } = this._resolveAssignee(repoKey, createdBy, assignTo, targetTeam);

    this.db.prepare(`
      INSERT INTO tasks (
        id, repo_key, title, spec, refs_json, status, created_by, assigned_to, reviewer, review_notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL, ?, ?)
    `).run(
      id,
      repoKey,
      String(title || '').trim(),
      String(spec || '').trim(),
      JSON.stringify(cleanRefs),
      createdBy,
      assignee,
      createdBy,
      now,
      now,
    );

    const task = this.getTask(id);
    let notification = null;
    let notifyError = null;
    if (autoNotify && repoPath && assignee !== createdBy) {
      try {
        notification = this.sendMessage({
          repoPath,
          fromSessionId: createdBy,
          to: assignee || broadcastTo || (targetTeam ? `team:${targetTeam}` : 'peer'),
          scope: targetTeam ? 'cross-team' : 'team',
          targetTeam,
          type: 'TASK_DELEGATE',
          priority: 'high',
          taskId: id,
          summary: `Task #${id}: ${task.title}`,
          refs: cleanRefs,
          body: task.spec,
          action: `Claim with bridge_task({ op: "claim", task_id: "${id}" }) and execute`,
        });
        if (notification.broadcast && notification.sent.length === 0) notifyError = 'NO_PEER: nenhuma outra sessão aberta.';
      } catch (err) {
        notifyError = err.message;
      }
    }
    return { task, notification, notifyError };
  }

  /** Destinatário de uma tarefa: id da sessão que a reserva, ou aviso geral sem reserva. */
  _resolveAssignee(repoKey, createdBy, assignTo, targetTeam) {
    const spec = String(assignTo || '').trim();
    if (!spec) return { assignee: null, broadcastTo: null };
    const creator = this.getSession(createdBy) || { id: createdBy, engine: 'cli', paired_with: null };
    if (spec === createdBy || (creator.alias && spec.toLowerCase() === creator.alias.toLowerCase())) {
      return { assignee: createdBy, broadcastTo: null };
    }
    const resolved = this.resolveRecipients(repoKey, creator, spec, { scope: targetTeam ? 'cross-team' : null, targetTeam });
    if (resolved.broadcast) return { assignee: null, broadcastTo: spec };
    return { assignee: resolved.targets[0].id, broadcastTo: null };
  }

  /**
   * A quem a tarefa pertence, do ponto de vista de `sessionId`: 'mine', 'other' ou 'free'.
   * Bancos antigos guardavam texto livre (apelido ou nome da ferramenta) em `assigned_to`.
   */
  _taskOwnership(task, sessionId) {
    const owner = task.assigned_to;
    if (!owner) return 'free';
    if (owner === sessionId) return 'mine';
    if (this.getSession(owner)) return 'other';
    const key = owner.toLowerCase();
    const me = this.getSession(sessionId);
    if (me && [me.alias?.toLowerCase(), me.engine].includes(key)) return 'mine';
    const someone = this.listSessions(task.repo_key, { activeOnly: false })
      .some((s) => [s.alias?.toLowerCase(), s.engine].includes(key));
    return someone ? 'other' : 'free';
  }

  _assertTaskOpen(task) {
    if (CLOSED_TASK_STATUSES.includes(task.status)) {
      throw taskError('TASK_CLOSED', `#${task.id} já está ${task.status === 'approved' ? 'aprovada' : 'cancelada'}.`);
    }
  }

  getTask(taskId) {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) || null;
  }

  listTasks(repoKey, { status = null, limit = 30 } = {}) {
    if (status) {
      return this.db.prepare(
        'SELECT * FROM tasks WHERE repo_key = ? AND status = ? ORDER BY updated_at DESC LIMIT ?',
      ).all(repoKey, status, limit);
    }
    return this.db.prepare(
      'SELECT * FROM tasks WHERE repo_key = ? ORDER BY updated_at DESC LIMIT ?',
    ).all(repoKey, limit);
  }

  claimTask({ taskId, sessionId }) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found.`);
    this._assertTaskOpen(task);
    if (this._taskOwnership(task, sessionId) === 'other') {
      throw task.status === 'open'
        ? taskError('TASK_RESERVED', `#${taskId} está reservada para ${task.assigned_to}.`)
        : taskError('TASK_TAKEN', `#${taskId} já está com ${task.assigned_to}.`);
    }
    if (task.status === 'in_review') return task; // já entregue por esta sessão
    // Só vale se ninguém mexeu na tarefa desde a leitura acima (outra IA pode assumir ao mesmo tempo).
    const changed = this.db.prepare(
      "UPDATE tasks SET status = 'claimed', assigned_to = ?, updated_at = ? WHERE id = ? AND status = ? AND assigned_to IS ?",
    ).run(sessionId, Date.now(), taskId, task.status, task.assigned_to).changes;
    return changed ? this.getTask(taskId) : this.claimTask({ taskId, sessionId });
  }

  submitTask({ taskId, sessionId, notes = '', refs = [], repoPath = null, autoNotify = true }) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found.`);
    this._assertTaskOpen(task);
    if (this._taskOwnership(task, sessionId) === 'other') {
      throw taskError('TASK_NOT_OWNER', `#${taskId} está com ${task.assigned_to}; só ela pode entregar.`);
    }
    const now = Date.now();
    const mergedRefs = refs && refs.length > 0 ? normalizeRefs(refs) : safeParseArray(task.refs_json);

    this.db.prepare(
      "UPDATE tasks SET status = 'in_review', assigned_to = COALESCE(assigned_to, ?), refs_json = ?, review_notes = ?, updated_at = ? WHERE id = ?",
    ).run(sessionId, JSON.stringify(mergedRefs), notes || null, now, taskId);

    const updated = this.getTask(taskId);
    let notification = null;
    let notifyError = null;
    if (autoNotify && repoPath) {
      try {
        const target = task.reviewer && task.reviewer !== sessionId ? task.reviewer : (task.created_by !== sessionId ? task.created_by : 'peer');
        notification = this.sendMessage({
          repoPath,
          fromSessionId: sessionId,
          to: target,
          type: 'REVIEW_REQ',
          priority: 'high',
          taskId,
          summary: `Review requested for #${taskId}: ${task.title}`,
          refs: mergedRefs,
          body: notes,
          action: `Review refs and call bridge_task({ op: "review", task_id: "${taskId}", verdict: "approved"|"changes_requested", notes: "..." })`,
        });
      } catch (err) {
        notifyError = err.message;
      }
    }
    return { task: updated, notification, notifyError };
  }

  reviewTask({ taskId, sessionId, verdict, notes = '', refs = [], repoPath = null, autoNotify = true }) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found.`);
    if (task.status === 'cancelled') this._assertTaskOpen(task);
    const cleanVerdict = verdict === 'approved' ? 'approved' : 'changes_requested';
    const now = Date.now();

    this.db.prepare(
      'UPDATE tasks SET status = ?, reviewer = ?, review_notes = ?, updated_at = ? WHERE id = ?',
    ).run(cleanVerdict, sessionId, notes || null, now, taskId);

    const updated = this.getTask(taskId);
    let notification = null;
    let notifyError = null;
    if (autoNotify && repoPath) {
      try {
        const target = task.assigned_to && task.assigned_to !== sessionId ? task.assigned_to : 'peer';
        notification = this.sendMessage({
          repoPath,
          fromSessionId: sessionId,
          to: target,
          type: 'REVIEW_RES',
          priority: cleanVerdict === 'changes_requested' ? 'high' : 'normal',
          taskId,
          summary: `Task #${taskId} ${cleanVerdict.toUpperCase()}: ${task.title}`,
          refs: normalizeRefs(refs),
          body: notes,
          action: cleanVerdict === 'approved'
            ? 'Release any held locks and proceed to next task'
            : 'Address review notes and resubmit task',
        });
      } catch (err) {
        notifyError = err.message;
      }
    }
    return { task: updated, notification, notifyError };
  }

  /** Cancela uma tarefa em aberto. Só quem a criou (ou o usuário) pode; avisa quem estava com ela. */
  /**
   * Delegação que ninguém assumiu: avisa quem criou, uma vez, para ela não esperar para sempre.
   * Chamado periodicamente pelo daemon. Tarefas com mais de 1 h já não têm quem as espere.
   */
  checkUnclaimedTasks({ nowMs = Date.now() } = {}) {
    const rows = this.db.prepare(`
      SELECT id, title, created_by FROM tasks t
      WHERE status = 'open' AND unclaimed_notified = 0 AND created_at BETWEEN ? AND ?
        AND EXISTS (SELECT 1 FROM messages m WHERE m.task_id = t.id AND m.type = 'TASK_DELEGATE')
    `).all(nowMs - UNCLAIMED_MAX_AGE_MS, nowMs - UNCLAIMED_AFTER_MS);
    for (const t of rows) {
      this.db.prepare('UPDATE tasks SET unclaimed_notified = 1 WHERE id = ?').run(t.id);
      this._notifyReservationEvent({
        toSessionId: t.created_by,
        type: 'TASK_UPDATE',
        summary: `Tarefa #${t.id} segue sem dona após 5 min: ${t.title}`,
        action: `Cancele com bridge_task({ op: "cancel", task_id: "${t.id}" }) e faça você, ou passe a outra sessão`,
        taskId: t.id,
      });
    }
    return rows.map((t) => t.id);
  }

  cancelTask({ taskId, sessionId, notes = '', repoPath = null }) {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found.`);
    if (sessionId !== task.created_by && sessionId !== 'user-owner') {
      throw taskError('TASK_NOT_OWNER', `#${taskId} foi criada por ${task.created_by}; só ela pode cancelar.`);
    }
    if (task.status === 'cancelled') return { task, notification: null, notifyError: null };
    this._assertTaskOpen(task);
    this.db.prepare("UPDATE tasks SET status = 'cancelled', review_notes = COALESCE(?, review_notes), updated_at = ? WHERE id = ?")
      .run(notes || null, Date.now(), taskId);

    let notification = null;
    let notifyError = null;
    if (repoPath && task.assigned_to && task.assigned_to !== sessionId) {
      try {
        notification = this.sendMessage({
          repoPath,
          fromSessionId: sessionId,
          to: task.assigned_to,
          type: 'TASK_UPDATE',
          priority: 'high',
          taskId,
          summary: `Tarefa #${taskId} cancelada: ${task.title}`,
          body: notes,
          action: 'Pare o trabalho nela e libere locks e reservas ligados a ela',
        });
      } catch (err) {
        notifyError = err.message;
      }
    }
    return { task: this.getTask(taskId), notification, notifyError };
  }

  // ---------------------------------------------------------------------------
  // Mutual File-Edit Leases & Global Mutex Locks
  // ---------------------------------------------------------------------------

  pruneExpiredLocks(repoKey) {
    const now = Date.now();
    this.db.prepare('DELETE FROM locks WHERE repo_key = ? AND expires_at <= ?').run(repoKey, now);
  }

  syncLocksSnapshot(repoKey, repoRoot) {
    if (!repoRoot || repoKey === GLOBAL_REPO_KEY) return;
    this.pruneExpiredLocks(repoKey);
    const active = this.db.prepare(
      'SELECT pattern, session_id, task_id, reason, acquired_at, expires_at FROM locks WHERE repo_key = ? ORDER BY acquired_at ASC',
    ).all(repoKey);

    try {
      this.prepareRepoDirs(repoRoot);
      writeJsonAtomic(getLocksSnapshotPath(repoRoot), {
        repo_key: repoKey,
        updated_at: Date.now(),
        locks: active,
      });
    } catch { /* non-fatal */ }
  }

  acquireLocks({ repoKey, repoRoot, sessionId, paths, ttlSec = DEFAULT_LOCK_TTL_SEC, taskId = null, reason = '' }) {
    this.pruneExpiredLocks(repoKey);
    const isGlobal = repoKey === GLOBAL_REPO_KEY;
    const cleanPaths = normalizeRefs(paths)
      .map((p) => (isGlobal ? p.trim().toLowerCase() : toRepoRelativePath(repoRoot, p)))
      .filter(Boolean);

    if (cleanPaths.length === 0) {
      throw new Error('acquireLocks requires at least one valid path.');
    }

    const boundedTtl = Math.min(MAX_LOCK_TTL_SEC, Math.max(15, Number(ttlSec) || DEFAULT_LOCK_TTL_SEC));
    const now = Date.now();
    const expiresAt = now + boundedTtl * 1000;
    const existing = this.db.prepare('SELECT * FROM locks WHERE repo_key = ?').all(repoKey);

    const conflicts = [];
    for (const reqPath of cleanPaths) {
      for (const lock of existing) {
        if (lock.session_id === sessionId) continue;
        if (isGlobal ? reqPath === lock.pattern : (matchesLockPattern(reqPath, lock.pattern) || matchesLockPattern(lock.pattern, reqPath))) {
          conflicts.push({
            requested: reqPath,
            held_pattern: lock.pattern,
            held_by: lock.session_id,
            task_id: lock.task_id,
            reason: lock.reason,
            expires_in_sec: Math.max(1, Math.round((lock.expires_at - now) / 1000)),
          });
        }
      }
    }

    if (conflicts.length > 0) {
      return { ok: false, conflicts, acquired: [] };
    }

    const upsert = this.db.prepare(`
      INSERT INTO locks (repo_key, pattern, session_id, task_id, reason, acquired_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo_key, pattern) DO UPDATE SET
        session_id = excluded.session_id,
        task_id = excluded.task_id,
        reason = excluded.reason,
        acquired_at = excluded.acquired_at,
        expires_at = excluded.expires_at
    `);
    for (const p of cleanPaths) {
      upsert.run(repoKey, p, sessionId, taskId || null, reason || '', now, expiresAt);
    }

    this.syncLocksSnapshot(repoKey, repoRoot);
    return {
      ok: true,
      acquired: cleanPaths,
      expires_at: expiresAt,
      ttl_sec: boundedTtl,
      conflicts: [],
    };
  }

  releaseLocks({ repoKey, repoRoot, sessionId, paths = null, force = false }) {
    this.pruneExpiredLocks(repoKey);
    const isGlobal = repoKey === GLOBAL_REPO_KEY;
    let released = 0;

    if (!paths || paths.length === 0) {
      const info = force
        ? this.db.prepare('DELETE FROM locks WHERE repo_key = ?').run(repoKey)
        : this.db.prepare('DELETE FROM locks WHERE repo_key = ? AND session_id = ?').run(repoKey, sessionId);
      released = info.changes;
    } else {
      const cleanPaths = normalizeRefs(paths)
        .map((p) => (isGlobal ? p.trim().toLowerCase() : toRepoRelativePath(repoRoot, p)))
        .filter(Boolean);
      for (const p of cleanPaths) {
        const info = force
          ? this.db.prepare('DELETE FROM locks WHERE repo_key = ? AND pattern = ?').run(repoKey, p)
          : this.db.prepare('DELETE FROM locks WHERE repo_key = ? AND pattern = ? AND session_id = ?').run(repoKey, p, sessionId);
        released += info.changes;
      }
    }

    this.syncLocksSnapshot(repoKey, repoRoot);
    return { released, remaining: this.listLocks(repoKey) };
  }

  listLocks(repoKey) {
    this.pruneExpiredLocks(repoKey);
    return this.db.prepare(
      'SELECT pattern, session_id, task_id, reason, acquired_at, expires_at FROM locks WHERE repo_key = ? ORDER BY acquired_at ASC',
    ).all(repoKey);
  }

  // ---------------------------------------------------------------------------
  // Shared Context Blackboard (Repo or Global `__machine__`)
  // ---------------------------------------------------------------------------

  setContext({ repoKey, key, value, updatedBy, expectedVersion = null, repoPath = null, notify = true }) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) throw new Error('Context key is required.');
    const existing = this.db.prepare(
      'SELECT * FROM contexts WHERE repo_key = ? AND key = ?',
    ).get(repoKey, cleanKey);

    if (expectedVersion !== null && expectedVersion !== undefined) {
      const currentVer = existing ? existing.version : 0;
      if (Number(expectedVersion) !== currentVer) {
        const err = new Error(
          `VERSION_CONFLICT: Context "${cleanKey}" is at version ${currentVer}, expected ${expectedVersion}. Read latest value first.`,
        );
        err.code = 'VERSION_CONFLICT';
        err.currentVersion = currentVer;
        throw err;
      }
    }

    const nextVer = existing ? existing.version + 1 : 1;
    const now = Date.now();
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);

    this.db.prepare(`
      INSERT INTO contexts (repo_key, key, value, version, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo_key, key) DO UPDATE SET
        value = excluded.value,
        version = excluded.version,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `).run(repoKey, cleanKey, serialized, nextVer, updatedBy, now);

    const record = this.getContext(repoKey, cleanKey);
    if (notify && repoPath) {
      try {
        const isGlobal = repoKey === GLOBAL_REPO_KEY;
        this.sendMessage({
          repoPath,
          fromSessionId: updatedBy,
          to: isGlobal ? 'open-team' : 'peer',
          scope: isGlobal ? 'open-team' : 'team',
          type: 'CONTRACT_SYNC',
          priority: 'normal',
          summary: `${isGlobal ? '[GLOBAL] ' : ''}Context "${cleanKey}" updated to v${nextVer}`,
          body: serialized.length <= 400 ? serialized : `Call bridge_context({ op: "get", ${isGlobal ? 'scope: "global", ' : ''}key: "${cleanKey}" }) for v${nextVer}.`,
        });
      } catch { /* peer may not be active yet */ }
    }
    return record;
  }

  getContext(repoKey, key) {
    return this.db.prepare(
      'SELECT * FROM contexts WHERE repo_key = ? AND key = ?',
    ).get(repoKey, key) || null;
  }

  listContexts(repoKey) {
    return this.db.prepare(
      'SELECT key, version, updated_by, updated_at, LENGTH(value) AS size_chars FROM contexts WHERE repo_key = ? ORDER BY updated_at DESC',
    ).all(repoKey);
  }

  deleteContext(repoKey, key) {
    const info = this.db.prepare('DELETE FROM contexts WHERE repo_key = ? AND key = ?').run(repoKey, key);
    return { deleted: info.changes > 0 };
  }

  // ---------------------------------------------------------------------------
  // Telemetry & Snapshots
  // ---------------------------------------------------------------------------

  getRepoStats(repoKey = null) {
    const msgStats = repoKey
      ? this.db.prepare(`
          SELECT
            COUNT(*) AS total_messages,
            SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_messages,
            SUM(CASE WHEN artifact_path IS NOT NULL THEN 1 ELSE 0 END) AS offloaded_artifacts,
            COALESCE(SUM(raw_bytes), 0) AS total_raw_bytes,
            COALESCE(SUM(wire_bytes), 0) AS total_wire_bytes
          FROM messages WHERE repo_key = ?
        `).get(repoKey)
      : this.db.prepare(`
          SELECT
            COUNT(*) AS total_messages,
            SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_messages,
            SUM(CASE WHEN artifact_path IS NOT NULL THEN 1 ELSE 0 END) AS offloaded_artifacts,
            COALESCE(SUM(raw_bytes), 0) AS total_raw_bytes,
            COALESCE(SUM(wire_bytes), 0) AS total_wire_bytes
          FROM messages
        `).get();

    const totalRaw = msgStats?.total_raw_bytes || 0;
    const totalWire = msgStats?.total_wire_bytes || 0;
    const savedBytes = Math.max(0, totalRaw - totalWire);

    return {
      total_messages: msgStats?.total_messages || 0,
      pending_messages: msgStats?.pending_messages || 0,
      offloaded_artifacts: msgStats?.offloaded_artifacts || 0,
      total_raw_bytes: totalRaw,
      total_wire_bytes: totalWire,
      tokens_saved_est: Math.round(savedBytes / 4),
      compression_pct: totalRaw > 0 ? Math.round((savedBytes / totalRaw) * 100) : 0,
    };
  }

  getRepoSnapshot(repoKey, sessionId = null) {
    const sessions = this.listSessions(repoKey);
    const locks = this.listLocks(repoKey);
    const tasks = this.listTasks(repoKey, { limit: 20 });
    const contexts = this.listContexts(repoKey);
    const messages = this.listMessages(repoKey, { limit: 40 });
    const stats = this.getRepoStats(repoKey);
    const self = sessionId ? this.getSession(sessionId) : null;
    const unread = sessionId ? this.countPendingMessages(sessionId) : 0;

    return {
      repo_key: repoKey,
      self,
      unread_count: unread,
      sessions,
      locks,
      tasks,
      contexts,
      messages,
      stats,
    };
  }
}

export function formatPeerShort(s) {
  const aliasPart = s.alias ? `/${s.alias}` : '';
  const rolePart = s.role ? ` role:${s.role}` : '';
  const focusPart = s.focus ? ` "${s.focus.slice(0, 40)}"` : '';
  return `${s.id}(${s.engine}${aliasPart}${rolePart})${focusPart}`;
}

function safeParseArray(raw) {
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}
