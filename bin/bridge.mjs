#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import {
  DEFAULT_PORT,
  ensureDir,
  getSignalsDir,
  getWakeFilePath,
  resolveRepoInfo,
} from '../src/paths.mjs';
import { deriveSessionId, formatInboxBlock } from '../src/protocol.mjs';
import { BridgeStore, formatPeerShort } from '../src/store.mjs';
import { isProcessAlive, readDaemonInfo, startDaemon, stopOutdatedDaemon } from '../src/daemon.mjs';
import { BridgeClient } from '../src/client.mjs';
import { runStdioMcpServer } from '../src/mcp-server.mjs';
import { runHook, readStdinUtf8 } from '../src/hooks.mjs';
import { detectSkillFormat, listSkills } from '../src/skills.mjs';
import { formatLocalShort, formatResourcesShort, parseReservationResources } from '../src/resources.mjs';
import {
  installGlobal,
  installRepo,
  runDoctor,
  uninstallGlobal,
  uninstallRepo,
} from '../src/installer.mjs';

const NOTIF_KIND_LABEL = { reservation_request: 'RESERVATION', question: 'QUESTION', request: 'REQUEST', reminder: 'REMINDER', alert: 'ALERT' };

function formatNotificationLine(n) {
  const parts = [`#${n.id} [${n.status}] ${NOTIF_KIND_LABEL[n.kind] || n.kind} ${n.from_team || '-'}/${n.from_session || '-'}`];
  if (n.reservation) parts.push(`${formatLocalShort(n.reservation.start_at)}-${formatLocalShort(n.reservation.end_at)} (${n.reservation.status})`);
  parts.push(n.summary);
  return parts.join(' · ');
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || 'help', rest: positionals.slice(1), flags };
}

function resolveWatchSession(flags, repo) {
  if (flags.session) return String(flags.session);
  if (process.env.ANTIGRAVITY_CONVERSATION_ID) {
    return deriveSessionId('antigravity', process.env.ANTIGRAVITY_CONVERSATION_ID);
  }
  if (process.env.CLAUDE_SESSION_ID) {
    return deriveSessionId('claude', process.env.CLAUDE_SESSION_ID);
  }
  const store = new BridgeStore();
  try {
    const engine = flags.engine || null;
    if (engine) {
      const s = store.getLatestSessionForEngine(repo.repoKey, engine);
      if (s) return s.id;
    }
    const all = store.listSessions(repo.repoKey);
    if (all.length > 0) return all[0].id;
    return null;
  } finally {
    store.close();
  }
}

async function runWatch(flags) {
  const repo = resolveRepoInfo(flags.repo || process.cwd());
  const sessionId = resolveWatchSession(flags, repo);
  if (!sessionId) {
    process.stderr.write('No active session found to watch. Pass --session <id>.\n');
    process.exit(1);
  }

  const timeoutSec = Math.max(1, Number(flags.timeout || 600));
  const signalsDir = ensureDir(getSignalsDir(repo.repoRoot));
  const wakeFile = getWakeFilePath(repo.repoRoot, sessionId);

  const tryConsume = () => {
    if (!fs.existsSync(wakeFile)) return false;
    const store = new BridgeStore();
    try {
      const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
      if (msgs.length > 0) {
        process.stdout.write(`${formatInboxBlock(msgs, sessionId)}\n`);
        return true;
      }
      return false;
    } finally {
      store.close();
    }
  };

  if (tryConsume()) {
    process.exit(0);
  }

  {
    const store = new BridgeStore();
    try {
      const msgs = store.consumePendingMessages(sessionId, { repoRoot: repo.repoRoot });
      if (msgs.length > 0) {
        process.stdout.write(`${formatInboxBlock(msgs, sessionId)}\n`);
        process.exit(0);
      }
    } finally {
      store.close();
    }
  }

  await new Promise((resolve) => {
    let done = false;
    let watcher = null;
    let interval = null;
    let timer = null;

    const finish = (code) => {
      if (done) return;
      done = true;
      try { watcher?.close(); } catch { /* ignore */ }
      clearInterval(interval);
      clearTimeout(timer);
      resolve(code);
    };

    try {
      watcher = fs.watch(signalsDir, () => {
        if (tryConsume()) finish(0);
      });
    } catch { /* fallback interval below */ }

    interval = setInterval(() => {
      if (tryConsume()) finish(0);
    }, 350);

    timer = setTimeout(() => {
      process.stdout.write(`WATCH_TIMEOUT after ${timeoutSec}s (session=${sessionId})\n`);
      finish(0);
    }, timeoutSec * 1000);
  });
}

async function main() {
  const { command, rest, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'daemon': {
      const port = Number(flags.port || process.env.AGY_CLAUDE_BRIDGE_PORT || DEFAULT_PORT);
      const { info, close } = await startDaemon({ port });
      process.stderr.write(`[agy-claude-bridge] daemon listening on http://${info.host}:${info.port} (dashboard: http://${info.host}:${info.port}/dashboard)\n`);
      const shutdown = async () => {
        await close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      break;
    }

    case 'mcp': {
      await runStdioMcpServer({
        engine: String(flags.engine || 'cli'),
        sessionId: flags.session ? String(flags.session) : null,
        repoPath: flags.repo ? String(flags.repo) : null,
        enableChannelPush: flags['no-channel'] ? false : true,
      });
      break;
    }

    case 'hook': {
      const engine = String(flags.engine || 'claude');
      const event = flags.event ? String(flags.event) : null;
      const raw = await readStdinUtf8();
      let payload = {};
      if (raw && raw.trim()) {
        try { payload = JSON.parse(raw); } catch { payload = {}; }
      }
      const { stdout, stderr, code } = await runHook({ engine, event, payload });
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
      process.exitCode = code;
      break;
    }

    case 'watch': {
      await runWatch(flags);
      break;
    }

    case 'install': {
      const dryRun = Boolean(flags['dry-run']);
      const skills = flags.skills ? String(flags.skills) : null;
      if (flags.global) {
        const homeDir = flags.home ? String(flags.home) : os.homedir();
        console.log(JSON.stringify(installGlobal({ homeDir, dryRun, skills }), null, 2));
      } else {
        console.log(JSON.stringify(installRepo(String(flags.repo || process.cwd()), { dryRun, skills }), null, 2));
      }
      if (!dryRun && await stopOutdatedDaemon()) {
        console.error('Daemon de versão anterior encerrado; o próximo uso inicia o atual.');
      }
      break;
    }

    case 'skills': {
      const repo = resolveRepoInfo(flags.repo ? String(flags.repo) : process.cwd());
      const active = detectSkillFormat({ repoRoot: repo.repoRoot, homeDir: flags.home ? String(flags.home) : os.homedir() });
      const list = active ? listSkills(active.format) : [];
      if (flags.json) {
        console.log(JSON.stringify({ format: active?.format || null, scope: active?.scope || null, skills: list }, null, 2));
      } else if (!active) {
        console.log('nenhum formato instalado; rode: bridge install --repo <caminho> [--skills padrao|independentes|roteiro]');
      } else {
        console.log(`Formato: ${active.format} (${active.scope === 'global' ? 'global' : 'projeto'})`);
        for (const s of list) console.log(`  ${s.name}: ${s.purpose}`);
      }
      break;
    }

    case 'uninstall': {
      const res = flags.global
        ? uninstallGlobal({ homeDir: flags.home ? String(flags.home) : os.homedir() })
        : uninstallRepo(String(flags.repo || process.cwd()));
      console.log(JSON.stringify(res, null, 2));
      if (res.leftovers.length > 0) {
        console.error(res.removed
          ? 'Nexus removido. Sobraram só pastas vazias, em uso por outro programa (veja "leftovers"); apague-as quando ele for fechado.'
          : 'Remoção incompleta: há arquivos em uso (veja "leftovers"). Feche o programa que os usa e rode uninstall de novo.');
      }
      if (!res.removed) process.exitCode = 1;
      break;
    }

    case 'doctor': {
      const res = runDoctor({
        repoPath: flags.repo ? String(flags.repo) : process.cwd(),
        homeDir: flags.home ? String(flags.home) : os.homedir(),
        checkGlobal: Boolean(flags.global),
      });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
      break;
    }

    case 'hardware': {
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const snap = await client.call('machine_snapshot', { includeHardware: true });
        const hw = snap.hardware;
        console.log(`=== Hardware Snapshot (${hw.hostname} / ${hw.platform}) ===`);
        console.log(`CPU  : ${hw.cpu.logicalCores} threads (${hw.cpu.utilizationPct}%) — ${hw.cpu.model}`);
        console.log(`RAM  : ${hw.ram.usedMb}/${hw.ram.totalMb} MiB (${hw.ram.utilizationPct}%) — reservável: ${hw.ram.reservableMb} MiB`);
        console.log(`DISK : ${hw.disk.usedGb}/${hw.disk.totalGb} GB (${hw.disk.utilizationPct}%) — livre: ${hw.disk.freeGb} GB`);
        console.log(`NET  : rx=${hw.network.rxMbps} Mbps | tx=${hw.network.txMbps} Mbps`);
        for (const g of hw.gpus) {
          console.log(`${g.label}: ${g.name} — util=${g.utilizationPct}% vram=${g.memoryUsedMb}/${g.memoryTotalMb} MiB temp=${g.temperatureC}°C${g.simulated ? ' [simulado]' : ''}`);
        }
      } finally {
        client.close();
      }
      break;
    }

    case 'schedule': {
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        if (flags.md) {
          const out = await client.call('resource_schedule_md', {});
          console.log(out.markdown);
        } else {
          const snap = await client.call('machine_snapshot', { includeHardware: false });
          console.log(`=== Agenda Global (${snap.reservations.length} reservas ativas/agendadas) ===`);
          for (const r of snap.reservations) {
            const owner = r.owner_type === 'user' ? 'USUÁRIO' : `${r.team_name}(${r.session_id})`;
            console.log(`  #${r.id} [${r.status}] ${owner} | ${formatResourcesShort(parseReservationResources(r))} | ${formatLocalShort(r.start_at)} -> ${formatLocalShort(r.end_at)}${r.reason ? ` | ${r.reason}` : ''}`);
          }
        }
      } finally {
        client.close();
      }
      break;
    }

    case 'reserve-user': {
      const client = new BridgeClient({ autoStartDaemon: true, allowDirectFallback: true });
      try {
        const res = await client.call('resource_reserve', {
          ownerType: 'user',
          preset: flags.resources ? 'custom' : String(flags.preset || 'gaming'),
          resources: flags.resources ? String(flags.resources).split(',').map((s) => s.trim()) : [],
          startAt: flags.start ? String(flags.start) : 'now',
          durationMin: Number(flags.duration || 120),
          reason: flags.reason ? String(flags.reason) : 'Uso pessoal do usuário',
        });
        console.log(JSON.stringify(res, null, 2));
      } finally {
        client.close();
      }
      break;
    }

    case 'cancel-reservation': {
      if (!flags.id) {
        process.stderr.write('Usage: bridge cancel-reservation --id <r_id>\n');
        process.exit(1);
      }
      const client = new BridgeClient({ autoStartDaemon: true, allowDirectFallback: true });
      try {
        const res = await client.call('resource_release', {
          reservationId: String(flags.id),
          status: 'cancelled',
          force: true,
        });
        console.log(JSON.stringify(res, null, 2));
      } finally {
        client.close();
      }
      break;
    }

    case 'status': {
      const repo = resolveRepoInfo(flags.repo || process.cwd());
      const daemon = readDaemonInfo();
      const daemonUp = Boolean(daemon && isProcessAlive(daemon.pid));
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const snap = await client.call('snapshot', { repoKey: repo.repoKey });
        const teams = await client.call('list_teams', {});
        console.log(`REPO: ${repo.repoKey} (${repo.repoRoot})`);
        console.log(`DAEMON: ${daemonUp ? `running http://${daemon.host}:${daemon.port} (pid ${daemon.pid})` : 'stopped (auto-starts on demand)'}`);
        console.log(`TEAMS ON MACHINE (${teams.length}): ${teams.map((t) => `${t.team_name}(${t.sessions.length})`).join(', ') || 'none'}`);
        console.log(`SESSIONS IN REPO (${snap.sessions.length}):`);
        for (const s of snap.sessions) {
          console.log(`  - ${formatPeerShort(s)}${s.paired_with ? ` paired:${s.paired_with}` : ''}`);
        }
        console.log(`LOCKS (${snap.locks.length}): ${snap.locks.map((l) => `${l.pattern}@${l.session_id}`).join(', ') || 'none'}`);
        console.log(`TASKS (${snap.tasks.length}): ${snap.tasks.map((t) => `#${t.id}[${t.status}]`).join(', ') || 'none'}`);
        console.log(`STATS: msgs=${snap.stats.total_messages} pending=${snap.stats.pending_messages} artifacts=${snap.stats.offloaded_artifacts} tokens_saved~=${snap.stats.tokens_saved_est} (${snap.stats.compression_pct}%)`);
      } finally {
        client.close();
      }
      break;
    }

    case 'peers': {
      const repo = resolveRepoInfo(flags.repo || process.cwd());
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const sessions = flags.all
          ? await client.call('list_teams', {})
          : await client.call('list_sessions', { repoKey: repo.repoKey });
        console.log(JSON.stringify(sessions, null, 2));
      } finally {
        client.close();
      }
      break;
    }

    case 'send': {
      const repo = resolveRepoInfo(flags.repo || process.cwd());
      const summary = flags.summary || rest.join(' ');
      if (!summary) {
        process.stderr.write('Usage: bridge send [--scope team|cross-team|open-team] [--team <name>] --to <id> --type STATUS --summary "..."\n');
        process.exit(1);
      }
      const client = new BridgeClient({ autoStartDaemon: true, allowDirectFallback: true });
      try {
        const res = await client.call('send_message', {
          repoPath: repo.repoRoot,
          fromSessionId: flags.from || 'cli-user',
          fromEngine: 'cli',
          scope: flags.scope ? String(flags.scope) : null,
          targetTeam: flags.team ? String(flags.team) : null,
          to: flags.to || (flags.scope === 'open-team' ? 'open-team' : flags.team ? `team:${flags.team}` : 'peer'),
          type: flags.type || 'STATUS',
          priority: flags.priority || 'normal',
          summary,
          action: flags.action || '',
          refs: flags.refs || [],
          body: flags.body || '',
          replyTo: flags['reply-to'] || null,
          taskId: flags.task || null,
        });
        console.log(JSON.stringify(res, null, 2));
      } finally {
        client.close();
      }
      break;
    }

    case 'inbox': {
      const repo = resolveRepoInfo(flags.repo || process.cwd());
      const sessionId = flags.session ? String(flags.session) : null;
      if (!sessionId) {
        process.stderr.write('Usage: bridge inbox --session <id> [--repo <path>]\n');
        process.exit(1);
      }
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const res = await client.call('consume_inbox', { sessionId, repoRoot: repo.repoRoot });
        console.log(res.messages.length ? formatInboxBlock(res.messages, sessionId) : `INBOX_EMPTY (session=${sessionId})`);
      } finally {
        client.close();
      }
      break;
    }

    case 'tasks': {
      const repo = resolveRepoInfo(flags.repo || process.cwd());
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const res = await client.call('task_list', { repoKey: repo.repoKey });
        console.log(JSON.stringify(res.tasks, null, 2));
      } finally {
        client.close();
      }
      break;
    }

    case 'locks': {
      const repo = resolveRepoInfo(flags.repo || process.cwd());
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const res = await client.call('lock_list', { repoKey: flags.global ? '__machine__' : repo.repoKey });
        console.log(JSON.stringify(res.locks, null, 2));
      } finally {
        client.close();
      }
      break;
    }

    case 'context': {
      const repo = resolveRepoInfo(flags.repo || process.cwd());
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const res = await client.call('context_list', { repoKey: flags.global ? '__machine__' : repo.repoKey });
        console.log(JSON.stringify(res.contexts, null, 2));
      } finally {
        client.close();
      }
      break;
    }

    case 'dashboard': {
      const daemon = readDaemonInfo();
      if (daemon && isProcessAlive(daemon.pid)) {
        console.log(`http://${daemon.host}:${daemon.port}/dashboard`);
      } else {
        const port = Number(flags.port || DEFAULT_PORT);
        const { info } = await startDaemon({ port });
        console.log(`Dashboard running at http://${info.host}:${info.port}/dashboard`);
      }
      break;
    }

    case 'notifications': {
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const res = await client.call('notifications_list', { status: flags.all ? 'all' : 'pending' });
        if (flags.json) {
          console.log(JSON.stringify(res.notifications, null, 2));
        } else if (res.notifications.length === 0) {
          console.log(flags.all ? 'Nenhuma notificação.' : 'Nenhuma notificação pendente.');
        } else {
          for (const n of res.notifications) console.log(formatNotificationLine(n));
        }
      } finally {
        client.close();
      }
      break;
    }

    case 'respond': {
      const actionFlags = ['confirm', 'deny', 'reschedule', 'answer', 'done', 'dismiss', 'cancel'].filter((a) => flags[a] !== undefined);
      if (!flags.id || actionFlags.length !== 1) {
        process.stderr.write('Usage: bridge respond --id <n_id> (--confirm | --deny [--text ".."] | --reschedule "DD/MM HH:MM" [--duration <min>] | --answer "texto" | --done [--text ".."] | --dismiss | --cancel)\n');
        process.exit(2);
      }
      const action = actionFlags[0];
      const value = flags[action];
      const text = action === 'answer' ? String(value === true ? '' : value) : (flags.text ? String(flags.text) : '');
      const client = new BridgeClient({ autoStartDaemon: false, allowDirectFallback: true });
      try {
        const res = await client.call('notification_respond', {
          id: String(flags.id),
          action,
          text,
          startAt: action === 'reschedule' ? String(value) : null,
          durationMin: flags.duration ? Number(flags.duration) : null,
        });
        const r = res.reservation;
        console.log(`#${res.notification.id} -> ${res.notification.status}${r ? ` (reserva #${r.id} ${r.status} ${formatLocalShort(r.start_at)}-${formatLocalShort(r.end_at)})` : ''}`);
      } finally {
        client.close();
      }
      break;
    }

    case 'help':
    default: {
      console.log(`Nexus Bridge (agy-claude-bridge) — Antigravity · Claude Code · Codex

Usage:
  bridge install --repo <path> | --global [--home <dir>] [--skills padrao|independentes|roteiro] [--dry-run]
  bridge skills [--repo <path>] [--json]
  bridge uninstall --repo <path> | --global
  bridge doctor [--repo <path>] [--global]
  bridge daemon [--port 7899]
  bridge dashboard
  bridge hardware
  bridge schedule [--md]
  bridge reserve-user [--preset gaming|exclusive] [--resources "gpu:0,ram:8GB"] [--start now|"22/12 20:00"] --duration 120 --reason "Jogando"
  bridge cancel-reservation --id <r_id>
  bridge notifications [--all] [--json]
  bridge respond --id <n_id> (--confirm | --deny | --reschedule "DD/MM HH:MM" [--duration <min>] | --answer "texto" | --done | --dismiss | --cancel) [--text ".."]
  bridge send [--scope team|cross-team|open-team] [--team <name>] --to <id> --type <TYPE> --summary "..."
  bridge watch [--session <id>] [--repo <path>] [--timeout 600]
  bridge status | peers [--all] | tasks | locks [--global] | context [--global] | inbox --session <id>`);
      break;
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[agy-claude-bridge] fatal: ${err.message}\n`);
  process.exit(1);
});
