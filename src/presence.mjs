import fs from 'node:fs';
import os from 'node:os';
import { getStateFilePath, writeJsonAtomic } from './paths.mjs';
import { detectSkillFormat } from './skills.mjs';

export const ACTIVE_TTL_MS = 600000; // sem atividade por 10 min, deixa de contar como ativa
export const LISTEN_TTL_MS = 45000; // a escuta renova a cada 10 s

/** Estado da sessão, ou null se o arquivo não existe ou está ilegível. */
export function readState(repoRoot, sessionId) {
  try {
    const raw = JSON.parse(fs.readFileSync(getStateFilePath(repoRoot, sessionId), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      state: raw.state || 'idle',
      token: raw.token || null,
      wakes: Number(raw.wakes) || 0,
      braked: Boolean(raw.braked),
      updated_at: Number(raw.updated_at) || 0,
    };
  } catch {
    return null;
  }
}

/** Mescla `patch` ao estado atual e renova `updated_at`. */
export function writeState(repoRoot, sessionId, patch = {}) {
  const current = readState(repoRoot, sessionId) || { state: 'idle', token: null, wakes: 0, braked: false };
  writeJsonAtomic(getStateFilePath(repoRoot, sessionId), { ...current, ...patch, updated_at: Date.now() });
}

/** 'ativa' (trabalhando), 'escutando' (parada, acorda com mensagem) ou 'fora'. */
export function presenceOf(repoRoot, sessionId, nowMs = Date.now()) {
  const s = readState(repoRoot, sessionId);
  if (!s) return 'fora';
  const age = nowMs - s.updated_at;
  if (s.state === 'active' && age <= ACTIVE_TTL_MS) return 'ativa';
  if (s.state === 'listening' && age <= LISTEN_TTL_MS) return 'escutando';
  return 'fora';
}

/** Valores que as skills de coordenação consultam, em uma linha. */
export function formatCoordination(settings, { repoRoot, homeDir = os.homedir() }) {
  const format = detectSkillFormat({ repoRoot, homeDir })?.format || 'nenhum';
  return `autonomia=${settings.autonomy} roteirista=${settings.script_author} formato=${format}`;
}
