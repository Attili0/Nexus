import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/daemon.mjs';
import { installRepo, runDoctor } from '../src/installer.mjs';
import { evaluateHook } from '../src/hooks.mjs';
import { presenceOf } from '../src/presence.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_BIN = path.resolve(__dirname, '..', 'bin', 'bridge.mjs');

class McpPeer {
  constructor(name, proc) {
    this.name = name;
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.channelEvents = [];
    this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      } else if (msg.method === 'notifications/claude/channel') {
        this.channelEvents.push(msg);
      }
    });
  }

  rpc(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`[${this.name}] RPC timeout on ${method}`));
      }, 10000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); } });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async tool(name, args = {}) {
    const res = await this.rpc('tools/call', { name, arguments: args });
    if (res.result?.isError) {
      throw new Error(`[${this.name}] tool ${name} failed: ${res.result.content[0].text}`);
    }
    return res.result.content[0].text;
  }

  async toolRaw(name, args = {}) {
    return this.rpc('tools/call', { name, arguments: args });
  }

  close() {
    this.rl.close();
    this.proc.stdin.end();
    this.proc.kill();
  }
}

/** Processo real de escuta, como o hook que cada ferramenta inicia ao terminar a vez. */
function startListening(engine, payload, env) {
  const event = engine === 'claude' ? 'Listen' : 'Stop';
  const proc = spawn(process.execPath, [BRIDGE_BIN, 'hook', '--engine', engine, '--event', event], { env });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d) => { stdout += d; });
  proc.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve) => proc.on('close', (code) => resolve({ code, stdout, stderr })));
  proc.stdin.end(JSON.stringify(payload));
  return { proc, done };
}

async function waitFor(check, label, timeoutMs = 10000) {
  const limit = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > limit) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function runSimulation() {
  const startedAt = Date.now();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-bridge-home-'));
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-bridge-teams-'));
  const repoQwen = path.join(baseDir, 'qwen4-audio');
  const repoMedlep = path.join(baseDir, 'medlep');
  const repoUi = path.join(baseDir, 'web-ui');
  const dbPath = path.join(tmpHome, 'bridge.db');

  const prevEnv = {
    home: process.env.AGY_CLAUDE_BRIDGE_HOME,
    gpus: process.env.AGY_BRIDGE_GPU_COUNT,
    ram: process.env.AGY_BRIDGE_RAM_RESERVABLE_MB,
  };
  process.env.AGY_CLAUDE_BRIDGE_HOME = tmpHome;
  process.env.AGY_BRIDGE_GPU_COUNT = '2';
  process.env.AGY_BRIDGE_RAM_RESERVABLE_MB = '16384';

  const env = {
    ...process.env,
    AGY_CLAUDE_BRIDGE_HOME: tmpHome,
    AGY_BRIDGE_GPU_COUNT: '2',
    AGY_BRIDGE_RAM_RESERVABLE_MB: '16384',
  };

  console.log('=== Nexus Bridge Multi-Team & Global Machine Simulation ===');
  for (const r of [repoQwen, repoMedlep, repoUi]) {
    fs.mkdirSync(path.join(r, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: r });
    execFileSync('git', ['config', 'user.email', 'sim@nexus.local'], { cwd: r });
    execFileSync('git', ['config', 'user.name', 'Nexus Sim'], { cwd: r });
    fs.writeFileSync(path.join(r, 'src', 'index.mjs'), 'export const ok = true;\n');
    execFileSync('git', ['add', '.'], { cwd: r });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: r });
  }

  installRepo(repoQwen, { homeDir: tmpHome });
  const doctor = runDoctor({ repoPath: repoQwen, homeDir: tmpHome });
  assert.equal(doctor.ok, true, JSON.stringify(doctor.checks));
  console.log('[OK] install --repo + doctor passed');

  const daemon = await startDaemon({ port: 0, dbPath, writeInfo: true });
  console.log(`[OK] Broker daemon listening on http://127.0.0.1:${daemon.info.port}`);

  const spawnPeer = (name, engine, session, repo) => new McpPeer(
    name,
    spawn(process.execPath, [BRIDGE_BIN, 'mcp', '--engine', engine, '--session', session, '--repo', repo], { env }),
  );

  // 3 distinct repositories (Teams) sharing the same PC:
  //   Team 1: qwen4-audio (agy-qwen + cc-qwen)
  //   Team 2: medlep      (cc-med)
  //   Team 3: web-ui      (cc-ui)
  const agyQwen = spawnPeer('agy-qwen', 'antigravity', 'agy-qwen1', repoQwen);
  const ccQwen = spawnPeer('cc-qwen', 'claude', 'cc-qwen1', repoQwen);
  const ccMed = spawnPeer('cc-med', 'claude', 'cc-med1', repoMedlep);
  const ccUi = spawnPeer('cc-ui', 'claude', 'cc-ui1', repoUi);

  try {
    await Promise.all([
      agyQwen.rpc('initialize', { protocolVersion: '2025-03-26' }),
      ccQwen.rpc('initialize', { protocolVersion: '2025-03-26' }),
      ccMed.rpc('initialize', { protocolVersion: '2025-03-26' }),
      ccUi.rpc('initialize', { protocolVersion: '2025-03-26' }),
    ]);

    // 1. Register teams & GPU requirement profiles
    await agyQwen.tool('bridge_status', { team_name: 'qwen4-audio', role: 'architect', pair_with: 'cc-qwen1' }).catch(() => null);
    await ccQwen.tool('bridge_status', { team_name: 'qwen4-audio', role: 'executor', gpu_requirement: '1_or_2' });
    await agyQwen.tool('bridge_status', { team_name: 'qwen4-audio', role: 'architect', pair_with: 'cc-qwen1' });
    await ccMed.tool('bridge_status', { team_name: 'medlep', role: 'executor', gpu_requirement: '1_or_2' });
    await ccUi.tool('bridge_status', { team_name: 'web-ui', role: 'executor', gpu_requirement: '0' });

    const machineStatus = await agyQwen.tool('bridge_status', { scope: 'machine' });
    assert.ok(machineStatus.includes('team:qwen4-audio'));
    assert.ok(machineStatus.includes('team:medlep'));
    assert.ok(machineStatus.includes('team:web-ui'));
    console.log('[OK] All 3 teams registered and visible in scope:"machine"');

    // 2. Intra-team lock guard inside qwen4-audio
    await ccQwen.tool('bridge_lock', { op: 'acquire', paths: ['src/index.mjs'], reason: 'refactor' });
    const blocked = evaluateHook({
      engine: 'antigravity',
      event: 'PreToolUse',
      dbPath,
      payload: {
        conversationId: 'qwen1000',
        workspacePaths: [repoQwen],
        toolCall: { name: 'edit_file', args: { Path: path.join(repoQwen, 'src', 'index.mjs') } },
      },
    });
    assert.equal(blocked.decision, 'deny');
    console.log('[OK] Intra-team PreToolUse mutual file lock verified');

    // 3. Hardware Scheduling: qwen4-audio (1_or_2 competing with medlep) reserves 1 GPU + 10GB RAM!
    const qwenRes = await ccQwen.tool('bridge_resource', {
      op: 'reserve',
      resources: ['gpu:auto', 'ram:10GB'],
      gpu_req: '1_or_2',
      start_at: '+30m',
      duration_min: 120,
      reason: 'Treino projetor audio',
    });
    const qwenResId = qwenRes.match(/#(r_[0-9a-f]+)/)[1];
    assert.ok(qwenRes.includes('GPU 1'), `Expected 1 GPU allocated under competition, got: ${qwenRes}`);
    assert.ok(qwenRes.includes('CUDA_VISIBLE_DEVICES=0'));
    console.log(`[OK] Elastic 1_or_2 allocated 1 GPU (competing team detected): #${qwenResId}`);

    // 4. Additive RAM OOM guard: medlep trying 10GB RAM at same window MUST be rejected!
    const oomAttempt = await ccMed.toolRaw('bridge_resource', {
      op: 'reserve',
      resources: ['gpu:1', 'ram:10GB'],
      start_at: '+30m',
      duration_min: 60,
      reason: 'T5 32B',
    });
    assert.equal(oomAttempt.result.isError, true);
    assert.ok(oomAttempt.result.content[0].text.includes('RESOURCE_CONFLICT'));
    console.log('[OK] Additive RAM guard prevented concurrent 10GB + 10GB > 16GB OOM!');

    // medlep with 6GB RAM on GPU 2 DOES run concurrently!
    const medRes = await ccMed.tool('bridge_resource', {
      op: 'reserve',
      resources: ['gpu:1', 'ram:6GB'],
      start_at: '+30m',
      duration_min: 60,
      reason: 'Avaliacao leve',
    });
    assert.ok(medRes.includes('GPU 2'));
    console.log('[OK] Parallel GPU 2 + 6GB RAM co-scheduled cleanly alongside GPU 1 + 10GB RAM');

    // 5. Cross-team messaging: qwen4-audio -> medlep (web-ui MUST stay isolated!)
    await ccQwen.tool('bridge_send', {
      scope: 'cross-team',
      target_team: 'medlep',
      type: 'QUESTION',
      summary: 'Vão liberar a GPU 2 no horário?',
    });
    const uiInbox1 = await ccUi.tool('bridge_inbox');
    assert.ok(uiInbox1.includes('INBOX_EMPTY'), `web-ui leaked cross-team message: ${uiInbox1}`);
    const medInbox1 = await ccMed.tool('bridge_inbox');
    assert.ok(medInbox1.includes('CROSS-TEAM') && medInbox1.includes('qwen4-audio'));
    console.log('[OK] cross-team message delivered ONLY to medlep (web-ui isolated)');

    // 6. Open-team messaging: global broadcast reaches ALL active teams
    await agyQwen.tool('bridge_send', {
      scope: 'open-team',
      type: 'STATUS',
      summary: 'Aviso global: janela de manutenção térmica às 22h',
    });
    const uiInbox2 = await ccUi.tool('bridge_inbox');
    const medInbox2 = await ccMed.tool('bridge_inbox');
    assert.ok(uiInbox2.includes('OPEN-TEAM'));
    assert.ok(medInbox2.includes('OPEN-TEAM'));
    console.log('[OK] open-team broadcast reached all active teams');

    // 7. User Priority Gaming Reservation via CSRF-protected Dashboard API
    const usrRes = await fetch(`http://127.0.0.1:${daemon.info.port}/api/ui/reserve-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ui-csrf': daemon.uiCsrfToken },
      body: JSON.stringify({ preset: 'gaming', startAt: 'now', durationMin: 120, reason: 'Jogando' }),
    }).then((r) => r.json());
    assert.equal(usrRes.ok, true);
    assert.ok(usrRes.result.shifted.length >= 2, `Expected both overlapping team turns shifted, got ${usrRes.result.shifted.length}`);
    console.log(`[OK] User gaming reservation preempted & shifted ${usrRes.result.shifted.length} agent turns!`);

    // 8. Export Markdown schedule & verify /api/machine + /dashboard
    const md = await agyQwen.tool('bridge_resource', { op: 'schedule' });
    assert.ok(md.includes('USUÁRIO') && md.includes('qwen4-audio') && md.includes('medlep'));

    const dashHtml = await fetch(`http://127.0.0.1:${daemon.info.port}/dashboard`).then((r) => r.text());
    assert.ok(dashHtml.includes('Máquina Global') && dashHtml.includes('Gantt'));
    const machineJson = await fetch(`http://127.0.0.1:${daemon.info.port}/api/machine`).then((r) => r.json());
    assert.equal(machineJson.teams.length, 3);
    assert.equal(machineJson.hardware.gpus.length, 2);

    // 9. Sessões paradas acordam com mensagens, sem ninguém tocar na janela
    const chief = spawnPeer('agy-chief', 'antigravity', 'agy-chefe001', repoUi);
    const worker = spawnPeer('cc-worker', 'claude', 'cc-exec0001', repoUi);
    const listeners = [];
    const listen = async (engine, id, payload) => {
      const l = startListening(engine, payload, env);
      listeners.push(l);
      await waitFor(() => presenceOf(repoUi, id) === 'escutando', `${id} escutando`);
      return l;
    };
    const listenWorker = () => listen('claude', 'cc-exec0001', { session_id: 'exec0001', cwd: repoUi });
    const listenChief = () => listen('antigravity', 'agy-chefe001', { conversationId: 'chefe001', workspacePaths: [repoUi], fullyIdle: true });
    try {
      for (const p of [chief, worker]) await p.rpc('initialize', { protocolVersion: '2025-03-26' });
      await worker.tool('bridge_status', {});
      await chief.tool('bridge_status', {});

      const w1 = await listenWorker();
      assert.match(await chief.tool('bridge_status', {}), /cc-exec0001\(claude[^)]*\) \(escutando\)/);
      const created = await chief.tool('bridge_task', { op: 'create', assign_to: 'cc-exec0001', title: 'Rodapé', spec: 'Objetivo: rodapé. Pronto quando: teste passa.' });
      const taskId = /#?(t_\w+)/.exec(created)[1];
      const woken = await w1.done;
      assert.equal(woken.code, 2, 'código 2 acorda o Claude Code');
      assert.ok(woken.stderr.includes(taskId));

      const c1 = await listenChief();
      await worker.tool('bridge_task', { op: 'claim', task_id: taskId });
      await worker.tool('bridge_task', { op: 'submit', task_id: taskId, notes: 'feito' });
      const back = JSON.parse((await c1.done).stdout);
      assert.equal(back.decision, 'continue');
      assert.ok(back.reason.includes(taskId) && back.reason.includes('REVIEW_REQ'));
      console.log('[OK] Idle sessions woke by message: task delegated, submitted and returned for review');

      // Freio: um despertar já foi usado; com limite 2, o segundo passa e o terceiro não
      await fetch(`http://127.0.0.1:${daemon.info.port}/api/ui/notification-settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-ui-csrf': daemon.uiCsrfToken },
        body: JSON.stringify({ wake_limit: 2 }),
      });
      const ask = () => chief.tool('bridge_send', { to: 'cc-exec0001', type: 'QUESTION', summary: 'E agora?' });
      const w2 = await listenWorker();
      await ask();
      assert.equal((await w2.done).code, 2);
      const w3 = await listenWorker();
      await ask();
      const stopped = await w3.done;
      assert.equal(stopped.code, 0, 'freio: não acorda');
      assert.equal(stopped.stderr, '');
      const alerts = await fetch(`http://127.0.0.1:${daemon.info.port}/api/notifications?status=pending`).then((r) => r.text());
      assert.ok(alerts.includes('parou de acordar'));
      console.log('[OK] Wake brake stopped the loop and alerted the user');
    } finally {
      for (const l of listeners) l.proc.kill();
      chief.close();
      worker.close();
    }

    console.log('\n=== Telemetry Summary ===');
    console.log(`Total Duration       : ${Date.now() - startedAt} ms`);
    console.log(`Active Teams (Repos) : ${machineJson.teams.length}`);
    console.log(`Active Reservations  : ${machineJson.reservations.length}`);
    console.log(`Shifted by User      : ${usrRes.result.shifted.length}`);
    console.log(`Cross/Open Messages  : ${machineJson.cross_messages.length}`);
    console.log(`Channel Events (med) : ${ccMed.channelEvents.length}`);
    console.log('=== MULTI-TEAM SIMULATION PASSED ===');
  } finally {
    agyQwen.close();
    ccQwen.close();
    ccMed.close();
    ccUi.close();
    await daemon.close();
    if (prevEnv.home === undefined) delete process.env.AGY_CLAUDE_BRIDGE_HOME;
    else process.env.AGY_CLAUDE_BRIDGE_HOME = prevEnv.home;
    if (prevEnv.gpus === undefined) delete process.env.AGY_BRIDGE_GPU_COUNT;
    else process.env.AGY_BRIDGE_GPU_COUNT = prevEnv.gpus;
    if (prevEnv.ram === undefined) delete process.env.AGY_BRIDGE_RAM_RESERVABLE_MB;
    else process.env.AGY_BRIDGE_RAM_RESERVABLE_MB = prevEnv.ram;
    try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    try { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

runSimulation().catch((err) => {
  console.error('SIMULATION FAILED:', err);
  process.exit(1);
});
