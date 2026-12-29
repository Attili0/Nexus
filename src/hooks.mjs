import fs from 'node:fs';
import path from 'node:path';
import {
  getLocksSnapshotPath,
  getSeenFilePath,
  isSameProject,
  readSessionHome,
  getWakeFilePath,
  matchesLockPattern,
  resolveRepoInfo,
  toRepoRelativePath,
  writeJsonAtomic,
} from './paths.mjs';
import { hasWakeSignal, takeWake, waitForWake } from './listen.mjs';
import { formatCoordination, presenceOf, readState, writeState } from './presence.mjs';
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
      });
    }
    return {};
  } catch {
    return engine === 'antigravity' && (event === 'PreToolUse' || payload.hookEventName === 'PreToolUse')
      ? { decision: 'allow' }
      : {};
  }
}

/**
 * Executa o hook como a ferramenta o chama, inclusive a espera da escuta.
 * Falha sempre aberta: qualquer erro vira "nada a dizer".
 */
export async function runHook({ engine, event, payload = {}, dbPath = null }) {
  const name = event || payload.hook_event_name || payload.hookEventName;
  try {
    if (engine === 'claude' && name === 'Listen') {
      if (listeningDisabledByEnv()) return { stdout: '', stderr: '', code: 0 };
      const { sessionId, repo } = claudeStyleContext('claude', payload, process.env.CLAUDE_SESSION_ID || '', dbPath);
      const r = await waitForWake({ sessionId, engine, repoRoot: repo.repoRoot, dbPath });
      // Código 2 com asyncRewake: o Claude Code acorda a sessão parada com o texto de stderr.
      return r.reason === 'message' ? { stdout: '', stderr: r.text, code: 2 } : { stdout: '', stderr: '', code: 0 };
    }
    let out = evaluateHook({ engine, event, payload, dbPath });
    if (name === 'Stop' && Object.keys(out).length === 0 && !listeningDisabledByEnv()) {
      if (engine === 'codex') {
        const { sessionId, repo } = claudeStyleContext('codex', payload, '', dbPath);
        const r = await waitForWake({ sessionId, engine, repoRoot: repo.repoRoot, dbPath });
        if (r.reason === 'message') out = { decision: 'block', reason: r.text };
      } else if (engine === 'antigravity' && antigravityMayListen(payload)) {
        const { sessionId, repo } = antigravityContext(payload);
        const r = await waitForWake({ sessionId, engine, repoRoot: repo.repoRoot, dbPath, interrupted: antigravityUserQueue(payload) });
        if (r.reason === 'message') out = { decision: 'continue', reason: r.text };
      }
    }
    return { stdout: `${JSON.stringify(out)}\n`, stderr: '', code: 0 };
  } catch {
    return { stdout: name === 'Listen' ? '' : '{}\n', stderr: '', code: 0 };
  }
}

/** Execuções sem janela (`codex exec`, `agy -p`) não devem ficar presas esperando mensagens. */
function listeningDisabledByEnv() {
  return ['1', 'true'].includes(String(process.env.AGY_CLAUDE_BRIDGE_NO_LISTEN || '').toLowerCase());
}

function antigravityMayListen(payload) {
  if (payload.fullyIdle === false) return false;
  if (['USER_CANCELED', 'ERROR'].includes(payload.terminationReason)) return false;
  // Um subagente parado na espera prenderia o agente que o chamou.
  return !payload.rootConversationId || payload.rootConversationId === payload.conversationId;
}

/**
 * Enquanto o hook Stop espera, o Antigravity põe na fila o que o usuário escreve e grava um
 * arquivo em `messages/undelivered`. Vê-lo é o sinal para devolver a vez. A pasta não é documentada.
 */
function antigravityUserQueue(payload) {
  if (!payload.artifactDirectoryPath) return () => false;
  const dir = path.join(payload.artifactDirectoryPath, '.system_generated', 'messages', 'undelivered');
  return () => {
    try { return fs.readdirSync(dir).length > 0; } catch { return false; }
  };
}

/** Marca a sessão como trabalhando. Grava no máximo a cada 30 s, para não pesar nos hooks. */
function markActive(repoRoot, sessionId, { userSpoke = false } = {}) {
  try {
    const s = readState(repoRoot, sessionId);
    const reset = userSpoke && Boolean(s?.wakes || s?.braked);
    if (s?.state === 'active' && !reset && Date.now() - s.updated_at < 30000) return;
    writeState(repoRoot, sessionId, { state: 'active', token: null, ...(reset ? { wakes: 0, braked: false } : {}) });
  } catch { /* o estado é só informativo */ }
}

/** Entrega imediata no fim da vez; null se não há nada que peça ação ou se o freio atuou. */
function takeWakeText(sessionId, repoRoot, dbPath) {
  if (!hasWakeSignal(repoRoot, sessionId)) return null;
  const store = new BridgeStore(dbPath || undefined);
  try {
    return takeWake({ store, sessionId, repoRoot })?.text || null;
  } finally {
    store.close();
  }
}

function antigravityContext(payload) {
  const nativeId = payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const sessionId = deriveSessionId('antigravity', nativeId || null);
  const startDir = (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0])
    || payload.cwd
    || process.cwd();
  return { nativeId, sessionId, repo: resolveRepoInfo(startDir) };
}

/** O cwd acompanha o shell da sessão: passar por uma pasta sem Git do mesmo projeto não a muda de time. */
function sessionRepo(cwd, sessionId, dbPath) {
  const repo = resolveRepoInfo(cwd);
  const home = readSessionHome(dbPath, sessionId);
  return isSameProject(repo, home) ? resolveRepoInfo(home) : repo;
}

function claudeStyleContext(engine, payload, nativeIdFallback, dbPath) {
  const nativeId = payload.session_id || nativeIdFallback || '';
  return {
    nativeId,
    sessionId: deriveSessionId(engine, nativeId || null),
    repo: sessionRepo(payload.cwd || process.cwd(), deriveSessionId(engine, nativeId || null), dbPath),
  };
}

function handleAntigravityHook(event, payload, dbPath) {
  const { nativeId, sessionId, repo } = antigravityContext(payload);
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

  // Stop: continua a vez se houver mensagem que peça ação (a espera fica em runHook)
  if (event === 'Stop') {
    if (!antigravityMayListen(payload)) {
      writeState(repo.repoRoot, sessionId, { state: 'idle', token: null });
      if (payload.terminationReason === 'USER_CANCELED') return {};
    }
    const text = takeWakeText(sessionId, repo.repoRoot, dbPath);
    return text ? { decision: 'continue', reason: text } : {};
  }

  // Fast-path PreInvocation: skip SQLite completely if already seen and no wake file!
  if (event === 'PreInvocation') {
    // Numa continuação do hook Stop, invocationNum segue contando; 0 é uma vez nova.
    const userSpoke = payload.invocationNum === 0 && readState(repo.repoRoot, sessionId)?.state !== 'active';
    markActive(repo.repoRoot, sessionId, { userSpoke });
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
            systemMessage: buildSessionBanner(self, repo, peers, store.getUserSettings()),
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
            systemMessage: buildSessionBanner(self, repo, peers, store.getUserSettings()),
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
function handleClaudeStyleHook(engine, event, payload, dbPath, { nativeIdFallback = '', extractTargets }) {
  const { nativeId, sessionId, repo } = claudeStyleContext(engine, payload, nativeIdFallback, dbPath);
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
    // Subagentes usam o id da sessão principal, mas a caixa e a escuta são só dela.
    if (payload.agent_id) return {};
    markActive(repo.repoRoot, sessionId);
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

  // Stop: só bloqueia com mensagem que peça ação. O consumo único e o freio impedem laço.
  if (event === 'Stop') {
    const text = takeWakeText(sessionId, repo.repoRoot, dbPath);
    return text ? { decision: 'block', reason: text } : {};
  }

  if (event === 'SessionEnd') {
    writeState(repo.repoRoot, sessionId, { state: 'idle', token: null }); // encerra a escuta
    return {};
  }

  // SessionStart não marca atividade: no Claude Code ele roda junto com a escuta e a derrubaria.
  if (event === 'UserPromptSubmit') {
    markActive(repo.repoRoot, sessionId, { userSpoke: !isAutomaticPrompt(payload.prompt) });
  }

  // SessionStart / UserPromptSubmit: register session once, deliver any pending messages
  if (event === 'SessionStart' || event === 'UserPromptSubmit') {
    const hasWake = fs.existsSync(wakePath);
    // Já apresentada nesta pasta, mas registrada em outra: apresenta-se de novo e volta ao time.
    const hasSeen = fs.existsSync(seenPath) && readSessionHome(dbPath, sessionId) === repo.repoRoot;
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
        parts.push(buildSessionBanner(self, repo, peers, store.getUserSettings()));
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

/** Um despertar pode chegar com cara de fala do usuário; ele não pode zerar o freio. */
function isAutomaticPrompt(prompt) {
  const text = String(prompt || '');
  return text.includes('<BRIDGE_INBOX') || /^\s*<(system-reminder|task-notification)\b/.test(text);
}

function buildSessionBanner(self, repo, peers, settings) {
  const peerList = peers.length > 0 ? peers.map((s) => `${formatPeerShort(s)} (${presenceOf(repo.repoRoot, s.id)})`).join(', ') : 'none yet';
  const team = self.team_name || repo.repoKey;
  return `[NEXUS BRIDGE] session_id="${self.id}" team="${team}" repo="${repo.repoKey}" peers=[${peerList}] ${formatCoordination(settings, { repoRoot: repo.repoRoot })}. Pass session_id="${self.id}" in bridge_* calls; reserve GPU/RAM/heavy CPU/Net via bridge_resource before use. Se não houver ferramentas bridge_* (procure também entre as ferramentas adiadas), esta sessão não carregou o Nexus: avise o usuário para reabrir a conversa (no Antigravity, o projeto); até lá não há como reservar por ele.`;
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
