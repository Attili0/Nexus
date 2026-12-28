import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, getArtifactsDir, BRIDGE_DIR_NAME } from './paths.mjs';

export const MSG_TYPES = Object.freeze([
  'TASK_DELEGATE',
  'REVIEW_REQ',
  'REVIEW_RES',
  'QUESTION',
  'ANSWER',
  'CONTRACT_SYNC',
  'STATUS',
  'BLOCKER',
  'ACK',
  'TASK_UPDATE',
  'RESOURCE_HANDOFF',
  'RESOURCE_DELAYED',
  'RESOURCE_CHALLENGE',
  'RESOURCE_REMINDER',
  'USER_PREEMPTION',
  'USER_REQUEST',
  'USER_CONFIRMED',
  'USER_DENIED',
  'USER_RESCHEDULED',
  'USER_EXPIRED',
  'USER_TIMEOUT',
]);

/** Tipos que pedem ação e por isso acordam uma sessão parada; os demais esperam a próxima vez. */
export const WAKE_TYPES = Object.freeze([
  'TASK_DELEGATE',
  'REVIEW_REQ',
  'REVIEW_RES',
  'QUESTION',
  'ANSWER',
  'BLOCKER',
  'TASK_UPDATE',
  'RESOURCE_HANDOFF',
  'RESOURCE_DELAYED',
  'RESOURCE_CHALLENGE',
  'RESOURCE_REMINDER',
  'USER_PREEMPTION',
  'USER_CONFIRMED',
  'USER_DENIED',
  'USER_RESCHEDULED',
  'USER_EXPIRED',
  'USER_TIMEOUT',
]);

export const PRIORITIES = Object.freeze(['low', 'normal', 'high', 'urgent']);

export const DEFAULT_MAX_INLINE_CHARS = 1200;
export const DEFAULT_PREVIEW_CHARS = 360;

export function generateId(prefix = 'm') {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

export function deriveSessionId(engine, nativeId) {
  const prefix = engine === 'antigravity' ? 'agy' : engine === 'claude' ? 'cc' : engine === 'codex' ? 'cdx' : 'cli';
  if (nativeId && typeof nativeId === 'string') {
    const cleaned = nativeId.trim().replace(/[^A-Za-z0-9-]/g, '');
    if (cleaned.length >= 6) {
      return `${prefix}-${cleaned.slice(0, 8).toLowerCase()}`;
    }
  }
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

export function normalizeRefs(refs) {
  if (!refs) return [];
  if (Array.isArray(refs)) {
    return refs
      .map((r) => String(r || '').trim())
      .filter(Boolean)
      .slice(0, 24);
  }
  if (typeof refs === 'string') {
    return refs
      .split(/[,\n]+/)
      .map((r) => r.trim())
      .filter(Boolean)
      .slice(0, 24);
  }
  return [];
}

export function estimateTokens(textOrBytes) {
  const bytes = typeof textOrBytes === 'number'
    ? textOrBytes
    : Buffer.byteLength(String(textOrBytes || ''), 'utf8');
  if (bytes <= 0) return 0;
  return Math.max(1, Math.ceil(bytes / 4));
}

export function sanitizeMsgType(type) {
  const upper = String(type || 'STATUS').trim().toUpperCase();
  if (MSG_TYPES.includes(upper)) return upper;
  return 'STATUS';
}

export function sanitizePriority(priority) {
  const lower = String(priority || 'normal').trim().toLowerCase();
  if (PRIORITIES.includes(lower)) return lower;
  return 'normal';
}

/**
 * Prepare message payload with automatic artifact offloading for large bodies.
 * Keeps wire messages small so peer LLM context windows stay ultra-lean.
 */
export function preparePayload({
  msgId,
  repoRoot,
  summary,
  action,
  refs,
  body,
  maxInlineChars = DEFAULT_MAX_INLINE_CHARS,
  previewChars = DEFAULT_PREVIEW_CHARS,
}) {
  const cleanSummary = String(summary || '').trim().replace(/\r?\n+/g, ' ').slice(0, 320);
  const cleanAction = action ? String(action).trim().replace(/\r?\n+/g, ' ').slice(0, 320) : '';
  const cleanRefs = normalizeRefs(refs);
  const bodyStr = body !== undefined && body !== null ? String(body).trim() : '';

  const rawContent = [cleanSummary, cleanAction, cleanRefs.join(', '), bodyStr].filter(Boolean).join('\n');
  const rawBytes = Buffer.byteLength(rawContent, 'utf8');

  let bodyInline = '';
  let artifactPath = null;
  let artifactBytes = 0;

  if (bodyStr.length > maxInlineChars) {
    artifactBytes = Buffer.byteLength(bodyStr, 'utf8');
    const relPath = `${BRIDGE_DIR_NAME}/artifacts/${msgId}.md`;
    if (repoRoot) {
      const artifactsDir = ensureDir(getArtifactsDir(repoRoot));
      const absPath = path.join(artifactsDir, `${msgId}.md`);
      fs.writeFileSync(absPath, bodyStr, 'utf8');
    }
    artifactPath = relPath;
    const preview = bodyStr.slice(0, previewChars).trim();
    bodyInline = `${preview}\n[...offloaded -> ${relPath} (${artifactBytes}B); read_file only if needed]`;
  } else {
    bodyInline = bodyStr;
  }

  return {
    summary: cleanSummary,
    action: cleanAction,
    refs: cleanRefs,
    bodyInline,
    artifactPath,
    artifactBytes,
    rawBytes,
  };
}

/**
 * Format a single message into the compact high-signal micro-wire protocol.
 * Omits empty fields to save tokens on every single turn.
 */
export function formatCompactMessage(msg) {
  const teamTag = msg.from_team && msg.scope && msg.scope !== 'team' ? `@${msg.from_team}` : '';
  const senderLabel = msg.from_engine && msg.from_role
    ? `${msg.from_session}${teamTag}(${msg.from_engine}/${msg.from_role})`
    : msg.from_engine
      ? `${msg.from_session}${teamTag}(${msg.from_engine})`
      : `${msg.from_session}${teamTag}`;

  const headerParts = [
    `BRIDGE #${msg.id}`,
    `from:${senderLabel}`,
    `type:${msg.type}`,
  ];
  if (msg.scope && msg.scope !== 'team') {
    headerParts.push(`scope:${msg.scope.toUpperCase()}`);
  }
  if (msg.priority && msg.priority !== 'normal') {
    headerParts.push(`pri:${msg.priority}`);
  }
  if (msg.task_id) {
    headerParts.push(`task:#${msg.task_id}`);
  }
  if (msg.reply_to) {
    headerParts.push(`reply:#${msg.reply_to}`);
  }

  const lines = [`[${headerParts.join(' ')}]`];
  if (msg.summary) {
    lines.push(`SUMMARY: ${msg.summary}`);
  }

  const refs = Array.isArray(msg.refs)
    ? msg.refs
    : typeof msg.refs_json === 'string' && msg.refs_json
      ? safeParseJsonArray(msg.refs_json)
      : [];
  if (refs.length > 0) {
    lines.push(`REFS: ${refs.join(', ')}`);
  }

  if (msg.body_inline) {
    lines.push(`BODY: ${msg.body_inline}`);
  }

  if (msg.action) {
    lines.push(`ACTION: ${msg.action}`);
  }

  return lines.join('\n');
}

/**
 * Wrap one or more compact messages inside a single `<BRIDGE_INBOX>` block.
 */
export function formatInboxBlock(messages, recipientSession) {
  if (!messages || messages.length === 0) return '';
  const body = messages.map((m) => formatCompactMessage(m)).join('\n---\n');
  return `<BRIDGE_INBOX to="${recipientSession}" count="${messages.length}">\n${body}\n</BRIDGE_INBOX>`;
}

/**
 * Compute byte/token savings for a formatted message vs. its raw payload.
 */
export function computeWireMetrics(rawBytes, formattedWireText) {
  const wireBytes = Buffer.byteLength(formattedWireText || '', 'utf8');
  const rawTokens = estimateTokens(rawBytes);
  const wireTokens = estimateTokens(wireBytes);
  const savedTokens = Math.max(0, rawTokens - wireTokens);
  return {
    rawBytes,
    wireBytes,
    rawTokensEst: rawTokens,
    wireTokensEst: wireTokens,
    tokensSavedEst: savedTokens,
  };
}

function safeParseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
