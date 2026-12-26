import fs from 'node:fs';
import {
  getLocksSnapshotPath,
  getSeenFilePath,
  getWakeFilePath,
  matchesLockPattern,
  resolveRepoInfo,
  toRepoRelativePath,
  writeJsonAtomic,
} from './paths.mjs';
import { deriveSessionId, formatInboxBlock } from './protocol.mjs';
import { BridgeStore, formatPeerShort } from './store.mjs';

/**
 * Read stdin completely (non-blocking if empty).
 */
export function readStdinUtf8() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

/**
 * Pure fast-path file check for mutual edit locks (<5ms, zero SQLite/HTTP).
 */
function findBlockingLock(repoRoot, sessionId, targetFilePath) {
  if (!targetFilePath) return null;
  const locksPath = getLocksSnapshotPath(repoRoot);
  if (!fs.existsSync(locksPath)) return null;

  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(locksPath, 'utf8'));
  } catch {
    return null;
  }

  const locks = Array.isArray(snapshot?.locks) ? snapshot.locks : [];
  if (locks.length === 0) return null;

  const rel = toRepoRelativePath(repoRoot, targetFilePath);
  if (!rel) return null;

  const now = Date.now();
  for (const lock of locks) {
    if (!lock || lock.expires_at <= now) continue;
    if (lock.session_id === sessionId) continue;
    if (matchesLockPattern(rel, lock.pattern)) {
      return {
        file: rel,
        pattern: lock.pattern,
        holder: lock.session_id,
        reason: lock.reason || '',
        expiresInSec: Math.max(1, Math.round((lock.expires_at - now) / 1000)),
      };
    }
  }
  return null;
}

/**
 * Execute a lifecycle hook for either Antigravity or Claude Code.
 * Always fails open on unexpected errors so it never wedges the user's editor/CLI.
 */
export function evaluateHook({ engine, event, payload = {}, dbPath = null }) {
  try {
    if (engine === 'antigravity') {
      return handleAntigravityHook(event || payload.hookEventName, payload, dbPath);
    }
    if (engine === 'claude') {
      return handleClaudeStyleHook('claude', event || payload.hook_event_name, payload, dbPath, {
        nativeIdFallback: process.env.CLAUDE_SESSION_ID || '',
        extractTargets: claudeTargets,
      });
    }
    if (engine === 'codex') {
      return handleClaudeStyleHook('codex', event || payload.hook_event_name, payload, dbPath, {
        nativeIdFallback: '',
        extractTargets: codexTargets,
        respectStopHookActive: true,
      });
    }
    return {};
  } catch {
    return engine === 'antigravity' && (event === 'PreToolUse' || payload.hookEventName === 'PreToolUse')
      ? { decision: 'allow' }
      : {};
  }
}

function handleAntigravityHook(event, payload, dbPath) {
  const nativeId = payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const sessionId = deriveSessionId('antigravity', nativeId || null);
  const startDir = (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0])
    || payload.cwd
    || process.cwd();
  const repo = resolveRepoInfo(startDir);
  const wakePath = getWakeFilePath(repo.repoRoot, sessionId);
  const seenPath = getSeenFilePath(repo.repoRoot, sessionId);

  // Fast-path PreToolUse: pure JSON snapshot check (<5ms)
  if (event === 'PreToolUse') {
    const args = payload.toolCall?.args || {};
    const targetPath = args.Path || args.TargetFile || args.path || args.file_path || '';
    const conflict = findBlockingLock(repo.repoRoot, sessionId, targetPath);
    if (conflict) {
      return {
        decision: 'deny',
        reason: `[NEXUS BRIDGE LOCK] "${conflict.file}" is leased by peer ${conflict.holder} (pattern: ${conflict.pattern}, ttl: ${conflict.expiresInSec}s${conflict.reason ? `, reason: ${conflict.reason}` : ''}). Coordinate via bridge_send or wait for bridge_lock release.`,
      };
    }
    return { decision: 'allow' };
  }

  // Fast-path Stop: if no `.wake` file exists, exit immediately
  if (event === 'Stop') {
    if (!fs.existsSync(wakePath)) {
      return {};
    }
    const store = new BridgeStore(dbPath || undefined);
    try {
      const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
      if (msgs.length === 0) return {};
      return {
        decision: 'continue',
        reason: formatInboxBlock(msgs, sessionId),
      };
    } finally {
      store.close();
    }
  }

  // Fast-path PreInvocation: skip SQLite completely if already seen and no wake file!
  if (event === 'PreInvocation') {
    const hasWake = fs.existsSync(wakePath);
    const hasSeen = fs.existsSync(seenPath);
    if (!hasWake && hasSeen) {
      return {};
    }

    const store = new BridgeStore(dbPath || undefined);
    try {
      const steps = [];
      if (!hasSeen) {
        const self = store.registerSession({
          sessionId,
          engine: 'antigravity',
          nativeId: nativeId || null,
          repoPath: repo.repoRoot,
          markBannerInjected: true,
        });
        writeSeenMarker(seenPath, sessionId, nativeId);
        const peers = store.listSessions(repo.repoKey).filter((s) => s.id !== self.id);
        steps.push({
          systemMessage: {
            systemMessage: buildSessionBanner(self, repo, peers),
          },
        });
      }
      if (hasWake) {
        const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
        if (msgs.length > 0) {
          steps.push({
            systemMessage: {
              systemMessage: formatInboxBlock(msgs, sessionId),
            },
          });
        }
      }
      return steps.length > 0 ? { injectSteps: steps } : {};
    } finally {
      store.close();
    }
  }

  if (event === 'SessionStart') {
    const store = new BridgeStore(dbPath || undefined);
    try {
      const self = store.registerSession({
        sessionId,
        engine: 'antigravity',
        nativeId: nativeId || null,
        repoPath: repo.repoRoot,
        markBannerInjected: true,
      });
      writeSeenMarker(seenPath, sessionId, nativeId);
      const peers = store.listSessions(repo.repoKey).filter((s) => s.id !== self.id);
      const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
      const steps = [
        {
          systemMessage: {
            systemMessage: buildSessionBanner(self, repo, peers),
          },
        },
      ];
      if (msgs.length > 0) {
        steps.push({
          systemMessage: {
            systemMessage: formatInboxBlock(msgs, sessionId),
          },
        });
      }
      return { injectSteps: steps };
    } finally {
      store.close();
    }
  }

  return {};
}

const PATCH_PATH_RE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/;

/**
 * File paths touched by a Codex `apply_patch` envelope, in order, without repeats.
 * Paths are returned as written; `toRepoRelativePath` normalizes them later.
 */
export function extractApplyPatchPaths(patchText) {
  if (typeof patchText !== 'string' || !patchText) return [];
  const out = [];
  for (const line of patchText.split(/\r?\n/)) {
    const m = PATCH_PATH_RE.exec(line);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function claudeTargets(payload) {
  const input = payload.tool_input || {};
  const target = input.file_path || input.notebook_path || input.path || '';
  return target ? [target] : [];
}

function codexTargets(payload) {
  const input = payload.tool_input || {};
  if (String(payload.tool_name || '') === 'apply_patch') {
    return extractApplyPatchPaths(input.command || input.patch || input.input || '');
  }
  const target = input.file_path || input.path || '';
  return target ? [target] : [];
}

/**
 * Hook handler shared by engines that speak Claude Code's hook format
 * (Claude Code and Codex): hookSpecificOutput.additionalContext, permissionDecision, Stop block.
 */
function handleClaudeStyleHook(engine, event, payload, dbPath, { nativeIdFallback = '', extractTargets, respectStopHookActive = false }) {
  const nativeId = payload.session_id || nativeIdFallback || '';
  const sessionId = deriveSessionId(engine, nativeId || null);
  const startDir = payload.cwd || process.cwd();
  const repo = resolveRepoInfo(startDir);
  const wakePath = getWakeFilePath(repo.repoRoot, sessionId);
  const seenPath = getSeenFilePath(repo.repoRoot, sessionId);

  // Fast-path PreToolUse: mutual file lock guard (<5ms)
  if (event === 'PreToolUse') {
    let conflict = null;
    for (const targetPath of extractTargets(payload)) {
      conflict = findBlockingLock(repo.repoRoot, sessionId, targetPath);
      if (conflict) break;
    }
    if (conflict) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[NEXUS BRIDGE LOCK] "${conflict.file}" is leased by peer ${conflict.holder} (pattern: ${conflict.pattern}, ttl: ${conflict.expiresInSec}s${conflict.reason ? `, reason: ${conflict.reason}` : ''}). Coordinate via bridge_send or wait for bridge_lock release.`,
        },
      };
    }
    return {};
  }

  // Fast-path PostToolUse: avoid double-reading right after bridge_inbox; skip SQLite if no wake file!
  if (event === 'PostToolUse') {
    const toolName = String(payload.tool_name || '');
    if (toolName.endsWith('bridge_inbox') || !fs.existsSync(wakePath)) {
      return {};
    }
    const store = new BridgeStore(dbPath || undefined);
    try {
      const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
      if (msgs.length === 0) return {};
      return {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: formatInboxBlock(msgs, sessionId),
        },
      };
    } finally {
      store.close();
    }
  }

  // Fast-path Stop: block only when unread messages exist (atomic consume prevents loops)
  if (event === 'Stop') {
    // Codex re-runs Stop after a block with stop_hook_active=true: never block twice in a row.
    if (respectStopHookActive && payload.stop_hook_active === true) return {};
    if (!fs.existsSync(wakePath)) {
      return {};
    }
    const store = new BridgeStore(dbPath || undefined);
    try {
      const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
      if (msgs.length === 0) return {};
      return {
        decision: 'block',
        reason: formatInboxBlock(msgs, sessionId),
      };
    } finally {
      store.close();
    }
  }

  // SessionStart / UserPromptSubmit: register session once, deliver any pending messages
  if (event === 'SessionStart' || event === 'UserPromptSubmit') {
    const hasWake = fs.existsSync(wakePath);
    const hasSeen = fs.existsSync(seenPath);
    if (event === 'UserPromptSubmit' && !hasWake && hasSeen) {
      return {};
    }

    const store = new BridgeStore(dbPath || undefined);
    try {
      const parts = [];
      if (!hasSeen) {
        const self = store.registerSession({
          sessionId,
          engine,
          nativeId: nativeId || null,
          repoPath: repo.repoRoot,
          markBannerInjected: true,
        });
        writeSeenMarker(seenPath, sessionId, nativeId);
        const peers = store.listSessions(repo.repoKey).filter((s) => s.id !== self.id);
        parts.push(buildSessionBanner(self, repo, peers));
      }
      if (hasWake) {
        const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
        if (msgs.length > 0) {
          parts.push(formatInboxBlock(msgs, sessionId));
        }
      }
      if (parts.length === 0) return {};
      return {
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: parts.join('\n'),
        },
      };
    } finally {
      store.close();
    }
  }

  return {};
}

function buildSessionBanner(self, repo, peers) {
  const peerList = peers.length > 0 ? peers.map(formatPeerShort).join(', ') : 'none yet';
  const team = self.team_name || repo.repoKey;
  return `[NEXUS BRIDGE] session_id="${self.id}" team="${team}" repo="${repo.repoKey}" peers=[${peerList}]. Pass session_id="${self.id}" in bridge_* calls; reserve GPU/RAM/heavy CPU/Net via bridge_resource before use.`;
}

function writeSeenMarker(seenPath, sessionId, nativeId) {
  try {
    writeJsonAtomic(seenPath, {
      session_id: sessionId,
      native_id: nativeId || null,
      pid: process.ppid,
      seen_at: Date.now(),
    });
  } catch {
    // non-fatal
  }
}
