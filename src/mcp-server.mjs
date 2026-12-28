import readline from 'node:readline';
import { resolveRepoInfo, VERSION } from './paths.mjs';
import {
  deriveSessionId,
  formatCompactMessage,
  formatInboxBlock,
  MSG_TYPES,
  PRIORITIES,
} from './protocol.mjs';
import { formatPeerShort, GLOBAL_REPO_KEY } from './store.mjs';
import { formatCoordination, presenceOf } from './presence.mjs';
import { formatLocalShort, formatResourcesShort, parseReservationResources } from './resources.mjs';
import { BridgeClient } from './client.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

/**
 * Lean 8-tool MCP surface covering intra-team, cross-team, open-team,
 * and global machine hardware scheduling (`__machine__`).
 */
export const MCP_TOOLS = [
  {
    name: 'bridge_status',
    description: 'Register/update session, pair 1:1 with a peer, set team_name/gpu_requirement, or inspect active peers (scope:"team") or all teams & machine reservations (scope:"machine").',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
        scope: { type: 'string', enum: ['team', 'machine'] },
        team_name: { type: 'string', description: 'Friendly team/project name for cross-team routing.' },
        gpu_requirement: { type: 'string', enum: ['0', '1', '2', '1_or_2'] },
        alias: { type: 'string' },
        role: { type: 'string' },
        focus: { type: 'string' },
        pair_with: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_send',
    description: 'Send a token-efficient message. scope:"team" (default), "cross-team" (one specific team via target_team or "team:<name>"), or "open-team" (broadcast to all active teams on this PC). Use refs instead of raw code.',
    inputSchema: {
      type: 'object',
      required: ['type', 'summary'],
      properties: {
        to: { type: 'string', description: 'Session ID, alias, "paired", "peer", "team:<name>", "open-team", or "broadcast".' },
        scope: { type: 'string', enum: ['team', 'cross-team', 'open-team'] },
        target_team: { type: 'string', description: 'Target team name or repo_key for cross-team messages.' },
        type: { type: 'string', enum: MSG_TYPES },
        priority: { type: 'string', enum: PRIORITIES },
        summary: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        body: { type: 'string' },
        action: { type: 'string' },
        reply_to: { type: 'string' },
        task_id: { type: 'string' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_ask',
    description: 'Send a message (team, cross-team, or open-team) and wait synchronously for reply_to via broker long-polling.',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: {
        to: { type: 'string' },
        scope: { type: 'string', enum: ['team', 'cross-team', 'open-team'] },
        target_team: { type: 'string' },
        type: { type: 'string', enum: MSG_TYPES },
        priority: { type: 'string', enum: PRIORITIES },
        summary: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        body: { type: 'string' },
        action: { type: 'string' },
        task_id: { type: 'string' },
        timeout_sec: { type: 'number' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_inbox',
    description: 'Read and consume unread messages (intra-team, cross-team, open-team, and scheduler alerts). Set wait_sec > 0 to long-poll.',
    inputSchema: {
      type: 'object',
      properties: {
        wait_sec: { type: 'number' },
        include_history: { type: 'boolean' },
        limit: { type: 'number' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_task',
    description: 'Shared tasks (create, claim, submit, review, cancel, list) with automatic peer notification. assign_to reserves the task: only that session can claim it. Only the creator can cancel.',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['create', 'claim', 'submit', 'review', 'cancel', 'list'] },
        task_id: { type: 'string' },
        title: { type: 'string' },
        spec: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        assign_to: { type: 'string', description: 'Session id, alias or engine (claude, antigravity, codex).' },
        target_team: { type: 'string' },
        verdict: { type: 'string', enum: ['approved', 'changes_requested'] },
        notes: { type: 'string' },
        status: { type: 'string' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_lock',
    description: 'Acquire/release advisory file leases (scope:"repo", enforced by PreToolUse) or named global mutexes (scope:"global").',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['acquire', 'release', 'list'] },
        scope: { type: 'string', enum: ['repo', 'global'] },
        paths: { type: 'array', items: { type: 'string' } },
        ttl_sec: { type: 'number' },
        task_id: { type: 'string' },
        reason: { type: 'string' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_context',
    description: 'Versioned blackboard for contracts/schemas (scope:"repo" or machine-wide scope:"global").',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['set', 'get', 'list', 'delete'] },
        scope: { type: 'string', enum: ['repo', 'global'] },
        key: { type: 'string' },
        value: { type: 'string' },
        expected_version: { type: 'number' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_resource',
    description: 'Coordinate shared machine hardware (GPUs, RAM, CPU, Net, Disk) across all teams with elastic 1_or_2 GPU scheduling, gap-packing, cascading extend, abandoned-reservation sweep, and live telemetry.',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['hardware', 'profile', 'reserve', 'activate', 'release', 'cancel', 'extend', 'schedule', 'sweep'] },
        resources: { type: 'array', items: { type: 'string' }, description: 'e.g. ["gpu:auto"], ["gpu:0","gpu:1"], ["ram:8GB"], ["cpu:heavy"], ["net:80"].' },
        gpu_req: { type: 'string', enum: ['0', '1', '2', '1_or_2'] },
        single_gpu_est_min: { type: 'number' },
        ram_mb: { type: 'number' },
        cpu_cores: { type: 'number' },
        net_pct: { type: 'number' },
        start_at: { type: 'string', description: '"auto" (gap-pack), "now", "+30m", "DD/MM HH:MM", or ISO.' },
        duration_min: { type: 'number' },
        extra_min: { type: 'number' },
        reservation_id: { type: 'string' },
        reason: { type: 'string' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
  {
    name: 'bridge_user',
    description: 'Talk to the human user: reserve a block of their time for long human work (watch/listen/read/play-test; they confirm, deny or reschedule), ask a question, or make a request. Answers arrive as ANSWER messages. If they answer in your own chat, call resolve.',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['reserve', 'ask', 'request', 'resolve', 'cancel', 'list'] },
        summary: { type: 'string', description: 'One line: what you need.' },
        action: { type: 'string', description: 'Instructions for the user.' },
        refs: { type: 'array', items: { type: 'string' } },
        body: { type: 'string' },
        duration_min: { type: 'number' },
        start_at: { type: 'string', description: 'Preference: "auto", "+2h", "DD/MM HH:MM" or ISO. The user decides.' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
        wait_sec: { type: 'number', description: 'ask/request: wait up to N s (max 300) for the answer.' },
        notification_id: { type: 'string' },
        answer_summary: { type: 'string' },
        session_id: { type: 'string' },
        repo_path: { type: 'string' },
      },
    },
  },
];

const USER_KIND_LABEL = { reservation_request: 'RESERVA', question: 'PERGUNTA', request: 'PEDIDO', reminder: 'LEMBRETE', alert: 'ALERTA' };

/** Aviso que não chegou precisa ser dito: senão a IA espera por quem nunca soube da tarefa. */
function undelivered(out) {
  return out.notifyError ? ` AVISO: ninguém foi avisado (${out.notifyError})` : '';
}

function formatUserItem(n) {
  const res = n.reservation;
  const parts = [`#${n.id} [${n.status}] ${USER_KIND_LABEL[n.kind] || n.kind}`];
  if (res) parts.push(`res #${res.id} ${res.status} ${formatLocalShort(res.start_at)}-${formatLocalShort(res.end_at)}`);
  parts.push(n.summary);
  if (n.response_text) parts.push(`resposta: ${n.response_text}`);
  return parts.join(' · ');
}

export function createMcpHandler({
  client,
  engine = 'cli',
  defaultSessionId = null,
  defaultRepoPath = null,
  onSessionBound = null,
  homeDir = undefined,
}) {
  let boundSessionId = defaultSessionId || (
    engine === 'antigravity' && process.env.ANTIGRAVITY_CONVERSATION_ID
      ? deriveSessionId('antigravity', process.env.ANTIGRAVITY_CONVERSATION_ID)
      : engine === 'claude' && process.env.CLAUDE_SESSION_ID
        ? deriveSessionId('claude', process.env.CLAUDE_SESSION_ID)
        : null
  );

  async function resolveSession(args = {}) {
    let repo = resolveRepoInfo(args.repo_path || defaultRepoPath || process.cwd());

    let sessionId = args.session_id || boundSessionId;
    if (!sessionId && engine === 'codex') {
      // Codex passes no session id to MCP servers: never guess between parallel Codex sessions.
      const active = (await client.call('list_sessions', { repoKey: repo.repoKey }))
        .filter((s) => s.engine === 'codex' && s.status !== 'offline');
      if (active.length > 1) {
        throw new Error(`AMBIGUOUS_SESSION: ${active.length} active Codex sessions in this repo (${active.map((s) => s.id).sort().join(', ')}). Pass session_id from your [NEXUS BRIDGE] banner.`);
      }
      if (active.length === 1) sessionId = active[0].id;
    }
    if (!sessionId) {
      const latest = await client.call('get_latest_session', { repoKey: repo.repoKey, engine });
      sessionId = latest?.id || deriveSessionId(engine, null);
    }

    // A pasta deste processo não é confiável: no Antigravity global é a do plugin. Sem repo_path,
    // vale a pasta já registrada para a sessão (os hooks a informam), senão ela sai do time.
    if (!args.repo_path) {
      const known = await client.call('get_session', { sessionId });
      if (known?.repo_root) repo = resolveRepoInfo(known.repo_root);
    }

    const session = await client.call('register_session', {
      sessionId,
      engine,
      alias: args.alias || null,
      role: args.role || null,
      teamName: args.team_name || null,
      focus: args.focus || null,
      repoPath: repo.repoRoot,
      pid: process.pid,
    });

    if (args.gpu_requirement) {
      await client.call('resource_profile', {
        sessionId: session.id,
        repoPath: repo.repoRoot,
        gpuReq: args.gpu_requirement,
      });
    }

    if (!boundSessionId || args.session_id) {
      boundSessionId = session.id;
      onSessionBound?.(session);
    }

    return { session, repo };
  }

  async function callTool(name, args = {}) {
    const { session, repo } = await resolveSession(args);

    switch (name) {
      case 'bridge_status': {
        if (args.scope === 'machine') {
          const machine = await client.call('machine_snapshot', { includeHardware: false });
          const teams = machine.teams || [];
          const resList = machine.reservations || [];
          const lines = [
            `MACHINE TEAMS (${teams.length}):`,
            ...teams.map((t) => `  - team:${t.team_name} (${t.repo_key}) sessions=[${t.sessions.map((s) => `${s.id}:${s.engine}${s.role ? '/' + s.role : ''}`).join(', ')}] gpu_req=[${t.profiles.map((p) => p.gpu_req).join(',') || '-'}]`),
            `ACTIVE RESERVATIONS (${resList.length}):`,
            ...(resList.length
              ? resList.map((r) => `  - #${r.id} [${r.status}] ${r.owner_type === 'user' ? 'USER' : r.team_name} (${formatResourcesShort(parseReservationResources(r))}) ${formatLocalShort(r.start_at)}-${formatLocalShort(r.end_at)}`)
              : ['  - none']),
          ];
          return lines.join('\n');
        }

        let pairResult = null;
        if (args.pair_with) {
          pairResult = await client.call('pair_sessions', {
            repoKey: repo.repoKey,
            sessionId: session.id,
            targetIdentifier: args.pair_with,
          });
        }
        const snap = await client.call('snapshot', { repoKey: repo.repoKey, sessionId: session.id });
        const self = pairResult ? pairResult.self : snap.self;
        const peers = (snap.sessions || []).filter((s) => s.id !== session.id);
        const settings = await client.call('settings_get', {});
        const peerText = (s) => `${formatPeerShort(s)} (${presenceOf(repo.repoRoot, s.id)})`;

        const lines = [
          `SELF: ${formatPeerShort(self)} team=${self.team_name || '-'} repo=${repo.repoKey} (${repo.repoRoot})`,
          `PAIRED: ${self.paired_with || 'none (auto-pairs if 1 opposite peer active)'}`,
          `UNREAD: ${snap.unread_count}`,
          `PEERS (${peers.length}): ${peers.length ? peers.map(peerText).join(' | ') : 'none'}`,
          `COORDENAÇÃO: ${formatCoordination(settings, { repoRoot: repo.repoRoot, homeDir })}`,
          `LOCKS (${snap.locks.length}): ${snap.locks.length ? snap.locks.map((l) => `${l.pattern}@${l.session_id}`).join(', ') : 'none'}`,
          `TASKS (${snap.tasks.length}): ${snap.tasks.slice(0, 6).map((t) => `#${t.id}[${t.status}] ${t.title}`).join(' | ') || 'none'}`,
          `STATS: msgs=${snap.stats.total_messages} offloaded=${snap.stats.offloaded_artifacts} saved_tokens~=${snap.stats.tokens_saved_est} (${snap.stats.compression_pct}%)`,
        ];
        return lines.join('\n');
      }

      case 'bridge_send': {
        const res = await client.call('send_message', {
          repoPath: repo.repoRoot,
          fromSessionId: session.id,
          fromEngine: engine,
          to: args.to,
          scope: args.scope || null,
          targetTeam: args.target_team || null,
          type: args.type,
          priority: args.priority,
          summary: args.summary,
          action: args.action,
          refs: args.refs,
          body: args.body,
          replyTo: args.reply_to,
          taskId: args.task_id,
        });
        if (res.broadcast) {
          return `BROADCAST [${(res.scope || 'team').toUpperCase()}] sent=${res.sent.length} targets=[${res.sent.map((m) => `${m.to_session}@${m.to_team}#${m.msg_id}`).join(', ')}]`;
        }
        const art = res.artifact_path ? ` artifact=${res.artifact_path}(${res.artifact_bytes}B)` : '';
        return `SENT #${res.msg_id} [${res.scope.toUpperCase()}] -> ${res.to_session}@${res.to_team} [${res.type}] wire~=${res.wire_tokens_est}tok saved~=${res.tokens_saved_est}tok${art}`;
      }

      case 'bridge_ask': {
        const sent = await client.call('send_message', {
          repoPath: repo.repoRoot,
          fromSessionId: session.id,
          fromEngine: engine,
          to: args.to,
          scope: args.scope || null,
          targetTeam: args.target_team || null,
          type: args.type || 'QUESTION',
          priority: args.priority || 'high',
          summary: args.summary,
          action: args.action || 'Reply promptly using bridge_send with reply_to set to this message ID',
          refs: args.refs,
          body: args.body,
          taskId: args.task_id,
        });
        const firstMsg = sent.broadcast ? sent.sent[0] : sent;
        if (!firstMsg) {
          return 'ASK_FAILED: No active recipient matched.';
        }
        const timeoutSec = Math.max(1, Math.min(300, Number(args.timeout_sec) || 90));
        const waitRes = await client.wait({
          kind: 'reply',
          sessionId: session.id,
          replyToMsgId: firstMsg.msg_id,
          timeoutSec,
          repoRoot: repo.repoRoot,
        });
        if (waitRes.found && waitRes.reply) {
          return `REPLY RECEIVED (for #${firstMsg.msg_id}):\n${formatCompactMessage(waitRes.reply)}`;
        }
        return `ASK_TIMEOUT after ${timeoutSec}s for #${firstMsg.msg_id} -> ${firstMsg.to_session}. Run "bridge watch --session ${session.id}" in background or continue other work.`;
      }

      case 'bridge_inbox': {
        const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
        let msgs = (await client.call('consume_inbox', {
          sessionId: session.id,
          limit,
          repoRoot: repo.repoRoot,
        })).messages || [];

        if (msgs.length === 0 && Number(args.wait_sec) > 0) {
          const waitSec = Math.max(1, Math.min(120, Number(args.wait_sec)));
          const waited = await client.wait({
            kind: 'inbox',
            sessionId: session.id,
            timeoutSec: waitSec,
            repoRoot: repo.repoRoot,
          });
          msgs = waited.messages || [];
        }

        if (msgs.length > 0) {
          return formatInboxBlock(msgs, session.id);
        }

        if (args.include_history) {
          const hist = (await client.call('list_messages', {
            repoKey: repo.repoKey,
            sessionId: session.id,
            limit,
          })).messages || [];
          if (hist.length > 0) {
            return `INBOX_EMPTY (showing ${hist.length} recent):\n${hist.map(formatCompactMessage).join('\n---\n')}`;
          }
        }
        return `INBOX_EMPTY (session=${session.id})`;
      }

      case 'bridge_task': {
        switch (args.op) {
          case 'create': {
            const out = await client.call('task_create', {
              repoPath: repo.repoRoot,
              sessionId: session.id,
              title: args.title,
              spec: args.spec,
              refs: args.refs,
              assignTo: args.assign_to,
              targetTeam: args.target_team || null,
            });
            const notified = out.notification?.to_session || (out.notification?.sent ? `${out.notification.sent.length} peers` : null);
            return `TASK_CREATED #${out.task.id} [${out.task.status}] "${out.task.title}"${notified ? ` notified=${notified}` : ''}${undelivered(out)}`;
          }
          case 'claim': {
            const out = await client.call('task_claim', {
              taskId: args.task_id,
              sessionId: session.id,
            });
            return `TASK_CLAIMED #${out.task.id} by=${out.task.assigned_to}`;
          }
          case 'submit': {
            const out = await client.call('task_submit', {
              repoPath: repo.repoRoot,
              taskId: args.task_id,
              sessionId: session.id,
              notes: args.notes,
              refs: args.refs,
            });
            return `TASK_SUBMITTED #${out.task.id} status=${out.task.status}${out.notification ? ` notified=${out.notification.to_session}` : ''}${undelivered(out)}`;
          }
          case 'review': {
            const out = await client.call('task_review', {
              repoPath: repo.repoRoot,
              taskId: args.task_id,
              sessionId: session.id,
              verdict: args.verdict || 'changes_requested',
              notes: args.notes,
              refs: args.refs,
            });
            return `TASK_REVIEWED #${out.task.id} verdict=${out.task.status}${out.notification ? ` notified=${out.notification.to_session}` : ''}${undelivered(out)}`;
          }
          case 'cancel': {
            const out = await client.call('task_cancel', {
              repoPath: repo.repoRoot,
              taskId: args.task_id,
              sessionId: session.id,
              notes: args.notes,
            });
            return `TASK_CANCELLED #${out.task.id}${out.notification ? ` notified=${out.notification.to_session}` : ''}${undelivered(out)}`;
          }
          case 'list': {
            const out = await client.call('task_list', {
              repoKey: repo.repoKey,
              status: args.status,
            });
            if (!out.tasks.length) return 'TASKS_EMPTY';
            return out.tasks.map((t) => `#${t.id} [${t.status}] ${t.title} (by:${t.created_by} to:${t.assigned_to || '-'})`).join('\n');
          }
          default:
            throw new Error(`Unsupported bridge_task op: ${args.op}`);
        }
      }

      case 'bridge_lock': {
        const isGlobal = args.scope === 'global';
        const lockParams = isGlobal
          ? { repoKey: GLOBAL_REPO_KEY, repoRoot: null, isGlobal: true }
          : { repoKey: repo.repoKey, repoPath: repo.repoRoot, isGlobal: false };
        switch (args.op) {
          case 'acquire': {
            const res = await client.call('lock_acquire', {
              ...lockParams,
              sessionId: session.id,
              paths: args.paths,
              ttlSec: args.ttl_sec,
              taskId: args.task_id,
              reason: args.reason,
            });
            if (!res.ok) {
              const details = res.conflicts.map((c) => `${c.requested} conflicts with ${c.held_pattern} held by ${c.held_by} (${c.expires_in_sec}s left)`).join('; ');
              return `LOCK_CONFLICT: ${details}`;
            }
            return `LOCK_ACQUIRED [${isGlobal ? 'GLOBAL' : 'REPO'}] (${res.ttl_sec}s): ${res.acquired.join(', ')}`;
          }
          case 'release': {
            const res = await client.call('lock_release', {
              ...lockParams,
              sessionId: session.id,
              paths: args.paths,
            });
            return `LOCK_RELEASED [${isGlobal ? 'GLOBAL' : 'REPO'}] count=${res.released} remaining=${res.remaining.length}`;
          }
          case 'list': {
            const res = await client.call('lock_list', { repoKey: lockParams.repoKey });
            if (!res.locks.length) return 'LOCKS_EMPTY';
            const now = Date.now();
            return res.locks.map((l) => `${l.pattern} holder=${l.session_id} ttl=${Math.max(0, Math.round((l.expires_at - now) / 1000))}s${l.reason ? ` reason="${l.reason}"` : ''}`).join('\n');
          }
          default:
            throw new Error(`Unsupported bridge_lock op: ${args.op}`);
        }
      }

      case 'bridge_context': {
        const isGlobal = args.scope === 'global';
        const ctxKeyScope = isGlobal ? { repoKey: GLOBAL_REPO_KEY, isGlobal: true } : { repoKey: repo.repoKey, repoPath: repo.repoRoot, isGlobal: false };
        switch (args.op) {
          case 'set': {
            const rec = await client.call('context_set', {
              ...ctxKeyScope,
              sessionId: session.id,
              key: args.key,
              value: args.value,
              expectedVersion: args.expected_version,
            });
            return `CONTEXT_SET [${isGlobal ? 'GLOBAL' : 'REPO'}] key="${rec.key}" version=v${rec.version}`;
          }
          case 'get': {
            const res = await client.call('context_get', { repoKey: ctxKeyScope.repoKey, key: args.key });
            if (!res.context) return `CONTEXT_NOT_FOUND key="${args.key}"`;
            return `[CONTEXT "${res.context.key}" v${res.context.version} by:${res.context.updated_by}]\n${res.context.value}`;
          }
          case 'list': {
            const res = await client.call('context_list', { repoKey: ctxKeyScope.repoKey });
            if (!res.contexts.length) return 'CONTEXTS_EMPTY';
            return res.contexts.map((c) => `${c.key} v${c.version} (${c.size_chars}c by:${c.updated_by})`).join('\n');
          }
          case 'delete': {
            const res = await client.call('context_delete', { repoKey: ctxKeyScope.repoKey, key: args.key });
            return `CONTEXT_DELETE key="${args.key}" deleted=${res.deleted}`;
          }
          default:
            throw new Error(`Unsupported bridge_context op: ${args.op}`);
        }
      }

      case 'bridge_resource': {
        switch (args.op) {
          case 'hardware': {
            const snap = await client.call('machine_snapshot', { includeHardware: true });
            const hw = snap.hardware;
            const lines = [
              `CPU: ${hw.cpu.logicalCores}c (${hw.cpu.utilizationPct}%) — ${hw.cpu.model}`,
              `RAM: ${hw.ram.usedMb}/${hw.ram.totalMb}MB (${hw.ram.utilizationPct}%) reservable=${hw.ram.reservableMb}MB`,
              `DISK: ${hw.disk.usedGb}/${hw.disk.totalGb}GB (${hw.disk.utilizationPct}%) free=${hw.disk.freeGb}GB`,
              `NET: rx=${hw.network.rxMbps}Mbps tx=${hw.network.txMbps}Mbps`,
              ...hw.gpus.map((g) => `${g.label}: ${g.name} util=${g.utilizationPct}% vram=${g.memoryUsedMb}/${g.memoryTotalMb}MB temp=${g.temperatureC}C${g.simulated ? ' [sim]' : ''}`),
            ];
            return lines.join('\n');
          }
          case 'profile': {
            const prof = await client.call('resource_profile', {
              sessionId: session.id,
              repoPath: repo.repoRoot,
              gpuReq: args.gpu_req || '0',
              ramMb: args.ram_mb || 0,
              cpuCores: args.cpu_cores || 0,
              netPct: args.net_pct || 0,
              notes: args.reason || '',
            });
            return `PROFILE_SET session=${prof.session_id} team=${prof.team_name} gpu_req=${prof.gpu_req} ram=${prof.ram_mb}MB cpu=${prof.cpu_cores}c net=${prof.net_pct}%`;
          }
          case 'reserve': {
            const res = await client.call('resource_reserve', {
              sessionId: session.id,
              repoPath: repo.repoRoot,
              ownerType: 'agent',
              resources: args.resources || [],
              gpuReq: args.gpu_req || null,
              singleGpuEstMin: args.single_gpu_est_min || 0,
              startAt: args.start_at || 'auto',
              durationMin: args.duration_min || 60,
              reason: args.reason || '',
            });
            const r = res.reservation;
            const env = res.env_hint ? ` env="${res.env_hint}"` : '';
            return `RESERVED #${r.id} [${r.status}] (${res.resources_label}) ${formatLocalShort(r.start_at)} -> ${formatLocalShort(r.end_at)}${env}`;
          }
          case 'activate': {
            const res = await client.call('resource_activate', {
              reservationId: args.reservation_id,
              sessionId: session.id,
            });
            const r = res.reservation;
            return `ACTIVATED #${r.id} [in_use] ${formatLocalShort(r.start_at)} -> ${formatLocalShort(r.end_at)} shifted=${res.shifted.length}${r.env_hint ? ` env="${r.env_hint}"` : ''}`;
          }
          case 'release':
          case 'cancel': {
            const res = await client.call('resource_release', {
              reservationId: args.reservation_id,
              sessionId: session.id,
              status: args.op === 'cancel' ? 'cancelled' : 'completed',
            });
            const handoffText = res.handoffs.length
              ? ` handoffs=[${res.handoffs.map((h) => `${h.next_session_id}:${h.ready ? 'READY' : 'WAIT(' + h.waiting_on.join(',') + ')'}`).join(', ')}]`
              : '';
            return `RESOURCE_${args.op === 'cancel' ? 'CANCELLED' : 'RELEASED'} #${res.reservation.id}${handoffText}`;
          }
          case 'extend': {
            const res = await client.call('resource_extend', {
              reservationId: args.reservation_id,
              sessionId: session.id,
              extraMin: args.extra_min || 30,
            });
            return `EXTENDED #${res.reservation.id} new_end=${formatLocalShort(res.reservation.end_at)} shifted=${res.shifted.length}`;
          }
          case 'schedule': {
            const out = await client.call('resource_schedule_md', {});
            return out.markdown;
          }
          case 'sweep': {
            const res = await client.call('resource_sweep', {});
            return `SWEEP challenged=[${res.challenged.join(',')}] reclaimed=[${res.reclaimed.join(',')}]`;
          }
          default:
            throw new Error(`Unsupported bridge_resource op: ${args.op}`);
        }
      }

      case 'bridge_user': {
        const common = {
          sessionId: session.id,
          summary: args.summary,
          action: args.action || '',
          refs: args.refs || [],
          body: args.body || '',
          priority: args.priority || 'normal',
        };
        switch (args.op) {
          case 'reserve': {
            const r = await client.call('user_reserve', { ...common, durationMin: args.duration_min, startAt: args.start_at || 'auto' });
            const item = formatUserItem({ ...r.notification, reservation: r.reservation });
            return `USER_RESERVATION_REQUESTED ${item}${r.adjusted ? ' (horário ajustado à disponibilidade do usuário)' : ''}\nAguarde USER_CONFIRMED / USER_RESCHEDULED / USER_DENIED; não presuma confirmação.`;
          }
          case 'ask':
          case 'request': {
            const r = await client.call('user_ask', { ...common, kind: args.op === 'ask' ? 'question' : 'request' });
            const waitSec = Math.max(0, Math.min(300, Number(args.wait_sec) || 0));
            const head = `USER_${args.op.toUpperCase()}_SENT ${formatUserItem(r.notification)}`;
            if (waitSec > 0) {
              const w = await client.wait({ kind: 'reply', sessionId: session.id, replyToMsgId: r.origin_msg_id, timeoutSec: waitSec, repoRoot: repo.repoRoot });
              if (w.found && w.reply) return `${head}\nREPLY RECEIVED:\n${formatCompactMessage(w.reply)}`;
              return `${head}\ntimed_out after ${waitSec}s — resposta chegará como ANSWER (reply:#${r.origin_msg_id}); continue outro trabalho.`;
            }
            return `${head}\nAguardando o usuário; a resposta chegará como ANSWER (reply:#${r.origin_msg_id}).`;
          }
          case 'resolve': {
            const r = await client.call('user_resolve', { sessionId: session.id, notificationId: args.notification_id, answerSummary: args.answer_summary || '' });
            return `USER_ITEM_RESOLVED #${r.notification.id} [${r.notification.status}]`;
          }
          case 'cancel': {
            const r = await client.call('user_cancel', { sessionId: session.id, notificationId: args.notification_id });
            return `USER_ITEM_CANCELLED #${r.notification.id} [${r.notification.status}]`;
          }
          case 'list': {
            const r = await client.call('user_list', { sessionId: session.id, status: 'all' });
            return r.items.length ? r.items.map(formatUserItem).join('\n') : 'Nenhum item com o usuário.';
          }
          default:
            throw new Error(`Unknown bridge_user op: ${args.op}`);
        }
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const version = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: version,
          capabilities: {
            tools: {},
            experimental: {
              'claude/channel': {},
            },
          },
          serverInfo: {
            name: 'agy-claude-bridge',
            version: VERSION,
          },
          instructions: 'Nexus Bridge connects sessions within a team (repo), across specific teams (cross-team), or globally (open-team), and coordinates shared PC hardware (GPUs, RAM, CPU, Net, Disk) via bridge_resource. Prefer refs over pasting code.',
        },
      };
    }

    if (method === 'notifications/initialized' || method === 'initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const text = await callTool(toolName, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text }], isError: false },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `ERROR: ${err.message}` }], isError: true },
        };
      }
    }

    if (isNotification) return null;

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { handleMessage, callTool, getBoundSessionId: () => boundSessionId };
}

export async function runStdioMcpServer({
  engine = 'cli',
  sessionId = null,
  repoPath = null,
  enableChannelPush = true,
} = {}) {
  const client = new BridgeClient({ autoStartDaemon: true, allowDirectFallback: true });
  let unsubscribe = null;
  let activeSessionId = sessionId;

  const writeFrame = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const attachChannelPush = (session) => {
    if (!enableChannelPush || engine !== 'claude') return;
    if (unsubscribe && activeSessionId === session.id) return;
    unsubscribe?.();
    activeSessionId = session.id;

    // Subscribe without repoKey filter so cross-team & open-team pushes arrive live too!
    unsubscribe = client.subscribeEvents({
      repoKey: null,
      sessionId: session.id,
      onEvent: async (evt) => {
        if (!evt || evt.event !== 'message' || !evt.payload) return;
        const msg = evt.payload;
        if (msg.to_session !== session.id) return;
        try {
          writeFrame({
            jsonrpc: '2.0',
            method: 'notifications/claude/channel',
            params: {
              content: msg.compact || `[BRIDGE #${msg.msg_id} from:${msg.from_session} type:${msg.type}] ${msg.summary}`,
              meta: {
                source: 'agy-claude-bridge',
                msg_id: msg.msg_id,
                scope: msg.scope || 'team',
                from: msg.from_session,
                from_team: msg.from_team || '',
                type: msg.type,
                priority: msg.priority || 'normal',
              },
            },
          });
        } catch (err) {
          process.stderr.write(`[agy-claude-bridge] channel push error: ${err.message}\n`);
        }
      },
      onError: () => {},
    });
  };

  const handler = createMcpHandler({
    client,
    engine,
    defaultSessionId: sessionId,
    defaultRepoPath: repoPath,
    onSessionBound: attachChannelPush,
  });

  if (sessionId && enableChannelPush && engine === 'claude') {
    const repo = resolveRepoInfo(repoPath || process.cwd());
    client.call('register_session', {
      sessionId,
      engine,
      repoPath: repo.repoRoot,
      pid: process.pid,
    }).then(attachChannelPush).catch(() => {});
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      return;
    }

    try {
      const response = await handler.handleMessage(parsed);
      if (response) writeFrame(response);
    } catch (err) {
      process.stderr.write(`[agy-claude-bridge] handler error: ${err.message}\n`);
      if (parsed.id !== undefined && parsed.id !== null) {
        writeFrame({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: err.message } });
      }
    }
  });

  await new Promise((resolve) => {
    rl.on('close', resolve);
  });

  unsubscribe?.();
  client.close();
}
