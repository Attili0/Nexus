import crypto from 'node:crypto';
import fs from 'node:fs';
import { getWakeFilePath } from './paths.mjs';
import { readState, writeState } from './presence.mjs';
import { formatInboxBlock } from './protocol.mjs';
import { BridgeStore } from './store.mjs';

// Pouco menos que o timeout de 24 h do hook, para encerrar por conta própria.
const DEFAULT_MAX_MS = 86340000;

/** O processo que abriu o hook ainda existe? Se morreu, ninguém leria a resposta. */
export function defaultParentAlive() {
  try {
    process.kill(process.ppid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Há pendência que peça ação? Lê só o arquivo de sinal, sem abrir o banco. */
export function hasWakeSignal(repoRoot, sessionId) {
  const file = getWakeFilePath(repoRoot, sessionId);
  if (!fs.existsSync(file)) return false;
  try {
    const wakeable = JSON.parse(fs.readFileSync(file, 'utf8')).wakeable;
    return wakeable === undefined || wakeable > 0; // sinal de versão anterior: o banco decide
  } catch {
    return true;
  }
}

/**
 * Entrega as pendências a uma sessão que está parando ou parada, respeitando o freio.
 * Devolve `{ text }`, `{ braked: true }` (nada consumido) ou null (nada que peça ação).
 */
export function takeWake({ store, sessionId, repoRoot }) {
  if (store.countWakeableMessages(sessionId) === 0) return null;
  const current = readState(repoRoot, sessionId);
  const wakes = current?.wakes || 0;
  if (wakes >= store.getUserSettings().wake_limit) {
    writeState(repoRoot, sessionId, { state: 'idle', token: null, braked: true });
    if (!current.braked) {
      const session = store.getSession(sessionId);
      store.insertNotification({
        kind: 'alert',
        from_session: sessionId,
        from_team: session?.team_name || null,
        repo_key: session?.repo_key || null,
        priority: 'high',
        summary: `A sessão ${sessionId} parou de acordar sozinha após ${wakes} mensagens seguidas. Escreva nela para continuar.`,
      });
    }
    return { braked: true };
  }
  const msgs = store.consumePendingMessages(sessionId, { limit: 100, repoRoot });
  if (msgs.length === 0) return null;
  writeState(repoRoot, sessionId, { state: 'active', token: null, wakes: wakes + 1 });
  return { text: formatInboxBlock(msgs, sessionId) };
}

/**
 * Espera, sem gastar tokens, até chegar uma mensagem que peça ação.
 * Só uma escuta por sessão: a mais nova assume, e qualquer atividade da sessão encerra a atual.
 * `interrupted` avisa que o usuário escreveu e a ferramenta está presa na espera (Antigravity).
 */
export async function waitForWake({
  sessionId,
  engine,
  repoRoot,
  dbPath = null,
  pollMs = 350,
  heartbeatMs = 10000,
  maxMs = DEFAULT_MAX_MS,
  parentAlive = defaultParentAlive,
  interrupted = () => false,
}) {
  const token = crypto.randomBytes(6).toString('hex');
  const startedAt = Date.now();
  const isMine = () => {
    const s = readState(repoRoot, sessionId);
    return !s || (s.state === 'listening' && s.token === token); // ilegível: o próximo batimento regrava
  };
  const leave = (reason) => {
    if (isMine()) writeState(repoRoot, sessionId, { state: 'idle', token: null });
    return { reason, text: '' };
  };
  const withStore = (fn) => {
    const store = new BridgeStore(dbPath || undefined);
    try { return fn(store); } finally { store.close(); }
  };

  let lastBeat = 0;
  let started = false;
  while (true) {
    if (started && !isMine()) return { reason: 'superseded', text: '' };
    if (Date.now() - lastBeat >= heartbeatMs) {
      if (!parentAlive()) return leave('orphan');
      const enabled = withStore((store) => {
        store.touchSession(sessionId);
        return store.getUserSettings().listen[engine];
      });
      if (!enabled) {
        writeState(repoRoot, sessionId, { state: 'idle', token: null });
        return { reason: 'disabled', text: '' };
      }
      if (started && !isMine()) return { reason: 'superseded', text: '' };
      writeState(repoRoot, sessionId, { state: 'listening', token });
      started = true;
      lastBeat = Date.now();
    }
    if (interrupted()) return leave('interrupted');
    if (hasWakeSignal(repoRoot, sessionId)) {
      if (!parentAlive()) return leave('orphan');
      const taken = withStore((store) => takeWake({ store, sessionId, repoRoot }));
      if (taken?.braked) return { reason: 'braked', text: '' };
      if (taken) return { reason: 'message', text: taken.text };
    }
    if (Date.now() - startedAt >= maxMs) return leave('expired');
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
