export function renderDashboardHtml({ defaultPort = 7899, uiCsrfToken = '' } = {}) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nexus Bridge — Máquina Global &amp; Times</title>
<style>
  :root {
    --bg: #080c14;
    --panel: #101725;
    --panel-2: #162033;
    --border: #24324a;
    --text: #e6edf7;
    --muted: #8fa1bc;
    --agy: #60a5fa;
    --cc: #f59e0b;
    --user: #fbbf24;
    --ok: #34d399;
    --warn: #fb923c;
    --err: #f87171;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--text); line-height: 1.4; }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 20px; background: var(--panel); border-bottom: 1px solid var(--border);
    gap: 12px; flex-wrap: wrap; position: sticky; top: 0; z-index: 20;
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 16px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 10px var(--ok); }
  .dot.offline { background: var(--err); box-shadow: 0 0 10px var(--err); }
  .tabs { display: flex; gap: 6px; align-items: center; }
  .tab {
    background: var(--panel-2); color: var(--muted); border: 1px solid var(--border);
    border-radius: 6px; padding: 6px 12px; cursor: pointer; font-weight: 600; font-size: 13px;
  }
  .tab.active { background: #1d4ed8; color: #fff; border-color: #2563eb; }
  select, input, button, textarea {
    background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 6px 9px; font-family: inherit; font-size: 12px;
  }
  button { cursor: pointer; font-weight: 600; }
  button:hover { border-color: var(--agy); }
  button.primary { background: #1d4ed8; border-color: #2563eb; color: #fff; }
  button.user-btn { background: #b45309; border-color: #d97706; color: #fff; }
  button.danger { background: rgba(248,113,113,.15); border-color: var(--err); color: var(--err); }
  .wrap { padding: 16px 20px 28px; max-width: 1520px; margin: 0 auto; }
  .hw-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; margin-bottom: 14px; }
  .card h2 {
    margin: 0; padding: 9px 14px; font-size: 11px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); background: var(--panel-2); border-bottom: 1px solid var(--border);
    display: flex; justify-content: space-between; align-items: center; gap: 8px;
  }
  .card-body { padding: 12px 14px; }
  .big-val { font-size: 24px; font-weight: 700; font-family: var(--mono); }
  .bar-bg { height: 10px; background: #0a101b; border-radius: 99px; overflow: hidden; border: 1px solid var(--border); position: relative; margin: 6px 0; }
  .bar-fill { height: 100%; background: var(--agy); transition: width .35s; }
  .bar-quota { position: absolute; top: 0; bottom: 0; background: rgba(251,191,36,.35); border-right: 2px solid var(--user); pointer-events: none; }
  .core-grid { display: grid; grid-template-columns: repeat(8, 1fr); gap: 3px; margin-top: 6px; }
  .core-cell { height: 22px; background: #0a101b; border: 1px solid #1e293b; border-radius: 2px; position: relative; overflow: hidden; }
  .core-fill { position: absolute; bottom: 0; left: 0; right: 0; background: var(--agy); }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-family: var(--mono); font-size: 10px; font-weight: 700; margin-right: 4px; }
  .badge.agy { background: rgba(96,165,250,.18); color: var(--agy); }
  .badge.claude { background: rgba(245,158,11,.18); color: var(--cc); }
  .badge.user { background: rgba(251,191,36,.25); color: var(--user); border: 1px solid rgba(251,191,36,.5); }
  .badge.ok { background: rgba(52,211,153,.18); color: var(--ok); }
  .badge.warn { background: rgba(251,146,60,.18); color: var(--warn); }
  .badge.err { background: rgba(248,113,113,.18); color: var(--err); }
  .badge.cli { background: rgba(143,161,188,.18); color: var(--muted); }
  .mono { font-family: var(--mono); }
  .muted { color: var(--muted); }
  .row-flex { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .two-col { display: grid; grid-template-columns: 1.4fr 1fr; gap: 14px; }
  @media (max-width: 1024px) { .two-col { grid-template-columns: 1fr; } }
  .gantt-wrap { overflow-x: auto; }
  .gantt-lane { display: grid; grid-template-columns: 120px 1fr; align-items: center; border-bottom: 1px solid #1a2438; min-height: 36px; }
  .gantt-label { font-family: var(--mono); font-size: 11px; color: var(--muted); padding: 4px 8px; }
  .gantt-track { position: relative; height: 28px; background: #0a101b; border-radius: 4px; overflow: hidden; }
  .gantt-block {
    position: absolute; top: 3px; bottom: 3px; border-radius: 4px; padding: 0 6px;
    font-size: 10px; font-weight: 700; display: flex; align-items: center; white-space: nowrap;
    overflow: hidden; text-overflow: ellipsis; color: #0b0f17; cursor: default;
  }
  .gantt-now { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--err); z-index: 5; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #1a2438; }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase; }
  .item { border: 1px solid var(--border); background: rgba(22,32,51,.55); border-radius: 6px; padding: 8px 10px; margin-bottom: 8px; font-size: 12px; }
  .toast { position: fixed; bottom: 18px; right: 18px; background: #1e293b; border: 1px solid var(--ok); color: var(--text); padding: 10px 14px; border-radius: 8px; font-size: 12px; display: none; z-index: 50; }
  .spark { width: 100%; height: 34px; display: block; margin-top: 6px; }
  .hidden { display: none !important; }
  .alert-box { margin-top: 6px; padding: 4px 8px; border-radius: 4px; background: rgba(248,113,113,.15); border: 1px solid var(--err); color: #fca5a5; font-size: 11px; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="dot" id="liveDot"></span>
    Nexus Bridge <span class="muted" style="font-weight:400;">Antigravity &harr; Claude Code</span>
  </div>
  <div class="tabs">
    <button class="tab active" id="tabMachine">🖥️ Máquina Global (__machine__)</button>
    <button class="tab" id="tabRepo">📁 Time / Repositório</button>
    <select id="repoSelect" class="hidden"><option value="">Carregando...</option></select>
    <button id="refreshBtn">Atualizar</button>
    <span class="mono muted">:${defaultPort}</span>
  </div>
</header>

<div class="wrap">
  <!-- GLOBAL MACHINE VIEW -->
  <div id="viewMachine">
    <div class="hw-grid" id="hwGrid">
      <div class="card"><div class="card-body muted">Carregando telemetria de hardware...</div></div>
    </div>

    <div class="card">
      <h2>
        <span>Agenda Visual de Recursos (Gantt)</span>
        <span class="row-flex">
          <button class="tab active" data-zoom="12">12h</button>
          <button class="tab" data-zoom="24">24h</button>
          <button class="tab" data-zoom="48">48h</button>
        </span>
      </h2>
      <div class="card-body gantt-wrap" id="ganttContainer"></div>
    </div>

    <div class="two-col">
      <div>
        <section class="card">
          <h2>👤 Reserva Prioritária do Usuário (Jogos / Uso Pessoal)</h2>
          <div class="card-body">
            <form id="userReserveForm" class="row-flex">
              <select id="usrPreset">
                <option value="gaming">🎮 Jogos (GPUs + 75% CPU + 50% RAM + 80% Rede)</option>
                <option value="exclusive">🔒 Exclusivo (100% da máquina)</option>
                <option value="custom">⚙️ Personalizado</option>
              </select>
              <input id="usrResources" placeholder="ex: gpu:0,ram:8GB" class="hidden" style="width:160px;">
              <input id="usrStart" value="now" placeholder="now ou 22/12 20:00" style="width:130px;">
              <input id="usrDuration" type="number" value="120" min="5" max="1440" style="width:80px;" title="Duração em minutos">
              <span class="muted" style="font-size:11px;">min</span>
              <input id="usrReason" placeholder="Motivo (ex: Jogando Cyberpunk)" style="flex:1; min-width:160px;">
              <button type="submit" class="user-btn">Reservar Agora</button>
            </form>
            <div class="muted" style="font-size:11px; margin-top:6px;">
              Reservas futuras remanejam automaticamente turnos agendados de agentes. Reservas imediatas enviam alerta urgente <code>USER_PREEMPTION</code> (nunca matam processos à força).
            </div>
          </div>
        </section>

        <section class="card">
          <h2>Tabela Cronológica de Reservas <span id="cntRes">0</span></h2>
          <div class="card-body" style="overflow-x:auto;">
            <table id="resTable">
              <thead><tr><th>ID</th><th>Recursos</th><th>Janela</th><th>Dono / Time</th><th>Estado</th><th>Motivo</th><th></th></tr></thead>
              <tbody></tbody>
            </table>
          </div>
        </section>

        <section class="card">
          <h2>Requisitos de GPU por Time / Sessão <span id="cntProfiles">0</span></h2>
          <div class="card-body" style="overflow-x:auto;">
            <table id="profTable">
              <thead><tr><th>Time</th><th>Sessão</th><th>GPU Req</th><th>RAM</th><th>CPU</th><th>Rede</th></tr></thead>
              <tbody></tbody>
            </table>
          </div>
        </section>
      </div>

      <div>
        <section class="card">
          <h2>📡 Enviar Mensagem Global / Cross-Team</h2>
          <div class="card-body">
            <form id="uiMsgForm" style="display:flex; flex-direction:column; gap:8px;">
              <div class="row-flex">
                <select id="msgScope">
                  <option value="open-team">open-team (todos os times)</option>
                  <option value="cross-team">cross-team (1 time específico)</option>
                </select>
                <select id="msgTargetTeam" class="hidden" style="flex:1;"></select>
                <select id="msgPriority">
                  <option value="high">pri: high</option>
                  <option value="urgent">pri: urgent</option>
                  <option value="normal">pri: normal</option>
                </select>
              </div>
              <input id="msgSummary" placeholder="Mensagem direta (1 linha)..." required>
              <button type="submit" class="primary">Enviar Mensagem</button>
            </form>
          </div>
        </section>

        <section class="card">
          <h2>Times Ativos na Máquina <span id="cntTeams">0</span></h2>
          <div class="card-body" id="teamsList"></div>
        </section>

        <section class="card">
          <h2>Feed Cross-Team &amp; Open-Team <span id="cntCrossMsgs">0</span></h2>
          <div class="card-body" id="crossMsgsList"></div>
        </section>
      </div>
    </div>
  </div>

  <!-- PER-REPO TEAM VIEW -->
  <div id="viewRepo" class="hidden">
    <div class="two-col">
      <div>
        <section class="card">
          <h2>Sessões &amp; Pareamento 1:1 <span id="cntSessions">0</span></h2>
          <div class="card-body" id="sessionsList"></div>
        </section>
        <section class="card">
          <h2>Locks de Arquivo (PreToolUse) <span id="cntLocks">0</span></h2>
          <div class="card-body" id="locksList"></div>
        </section>
        <section class="card">
          <h2>Blackboard do Time <span id="cntCtx">0</span></h2>
          <div class="card-body" id="ctxList"></div>
        </section>
      </div>
      <div>
        <section class="card">
          <h2>Tarefas (FSM) <span id="cntTasks">0</span></h2>
          <div class="card-body" id="tasksList"></div>
        </section>
        <section class="card">
          <h2>Fluxo de Mensagens <span id="cntMessages">0</span></h2>
          <div class="card-body" id="messagesList"></div>
        </section>
      </div>
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
const CSRF = ${JSON.stringify(uiCsrfToken)};
let mode = 'machine';
let activeRepo = '';
let ganttHours = 24;
let sse = null;

function esc(s) { return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getDate()) + '/' + p(d.getMonth()+1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function fmtRes(jsonOrArr) {
  let arr = jsonOrArr;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = []; } }
  return (arr || []).map(r => {
    if (r.kind === 'gpu') return 'GPU ' + (Number(r.resource.split(':')[1]) + 1);
    if (r.kind === 'ram') return 'RAM ' + Math.round(r.amount/1024*10)/10 + 'GB';
    if (r.kind === 'cpu') return 'CPU ' + r.amount + 'c';
    if (r.kind === 'net') return 'Rede ' + r.amount + '%';
    if (r.kind === 'disk') return 'Disco ' + r.amount + '%';
    return r.resource;
  }).join(', ');
}
function teamColor(name, isUser) {
  if (isUser) return '#fbbf24';
  const palette = ['#60a5fa', '#34d399', '#c084fc', '#f472b6', '#38bdf8', '#fb923c'];
  let h = 0; for (const c of String(name || 't')) h = (h * 31 + c.charCodeAt(0)) & 0xffff;
  return palette[h % palette.length];
}
function showToast(msg, isErr = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.borderColor = isErr ? 'var(--err)' : 'var(--ok)';
  el.style.display = 'block';
  setTimeout(() => { el.style.display = 'none'; }, 3500);
}
function sparkSvg(points, maxVal, color) {
  if (!points || points.length < 2) return '';
  const w = 260, h = 34;
  const max = Math.max(maxVal || 100, ...points, 1);
  const d = points.map((v, i) => {
    const x = (i / (points.length - 1)) * w;
    const y = h - Math.min(1, Math.max(0, v / max)) * (h - 4) - 2;
    return (i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none"><path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="2"/></svg>';
}

async function refreshMachine() {
  const data = await fetch('/api/machine').then(r => r.json());
  const hw = data.hardware;
  const hist = data.history || [];
  const resList = data.reservations || [];
  const now = Date.now();

  // Active Nexus holders per resource right now
  const activeNow = resList.filter(r => r.status === 'in_use' || (r.start_at <= now && r.end_at > now));
  const usedByRes = {};
  for (const r of activeNow) {
    let arr = []; try { arr = JSON.parse(r.resources_json || '[]'); } catch {}
    for (const x of arr) {
      if (!usedByRes[x.resource]) usedByRes[x.resource] = { amount: 0, holders: [] };
      usedByRes[x.resource].amount += Number(x.amount) || 0;
      usedByRes[x.resource].holders.push(r.owner_type === 'user' ? 'USUÁRIO' : r.team_name);
    }
  }

  // Hardware Cards
  const cards = [];
  for (const g of hw.gpus || []) {
    const vramPct = g.memoryTotalMb > 0 ? Math.round((g.memoryUsedMb / g.memoryTotalMb) * 100) : 0;
    const lease = usedByRes[g.id];
    const unmanaged = !g.simulated && !lease && g.utilizationPct > 25 && g.memoryUsedMb > 1200;
    const gHist = hist.map(pt => (pt.gpus?.find(x => x.id === g.id)?.utilPct) || 0);
    cards.push(
      '<div class="card"><div class="card-body">' +
        '<div class="row-flex" style="justify-content:space-between;"><strong>' + esc(g.label) + '</strong>' +
          '<span class="badge ' + (g.temperatureC >= 85 ? 'err' : g.temperatureC >= 75 ? 'warn' : 'ok') + '">' + g.temperatureC + '°C</span></div>' +
        '<div class="muted" style="font-size:11px;">' + esc(g.name) + (g.simulated ? ' [simulado]' : '') + (g.powerDrawW ? ' &middot; ' + g.powerDrawW + 'W' : '') + '</div>' +
        '<div class="row-flex" style="justify-content:space-between; margin-top:6px;"><span class="big-val">' + g.utilizationPct + '%</span><span class="mono muted">' + g.memoryUsedMb + '/' + g.memoryTotalMb + ' MiB</span></div>' +
        '<div class="bar-bg"><div class="bar-fill" style="width:' + vramPct + '%; background:' + (vramPct > 85 ? 'var(--err)' : 'var(--agy)') + ';"></div></div>' +
        sparkSvg(gHist, 100, '#60a5fa') +
        '<div style="font-size:11px; margin-top:4px;">Reserva Nexus: ' + (lease ? '<span class="badge ok">' + esc(lease.holders.join(', ')) + '</span>' : '<span class="badge cli">livre</span>') + '</div>' +
        (unmanaged ? '<div class="alert-box">⚠️ Uso sem reserva detectado na placa!</div>' : '') +
        (g.processes?.length ? '<div class="muted mono" style="font-size:10px; margin-top:4px;">PIDs: ' + g.processes.map(p => p.pid + '(' + p.usedMemoryMb + 'MB)').join(', ') + '</div>' : '') +
      '</div></div>'
    );
  }

  // CPU card
  const cpuReserved = usedByRes['cpu']?.amount || 0;
  const cpuQuotaPct = Math.min(100, Math.round((cpuReserved / Math.max(1, hw.cpu.logicalCores)) * 100));
  cards.push(
    '<div class="card"><div class="card-body">' +
      '<div class="row-flex" style="justify-content:space-between;"><strong>CPU</strong><span class="badge agy">' + hw.cpu.logicalCores + ' threads</span></div>' +
      '<div class="muted" style="font-size:11px;">' + esc(hw.cpu.model) + '</div>' +
      '<div class="row-flex" style="justify-content:space-between; margin-top:6px;"><span class="big-val">' + hw.cpu.utilizationPct + '%</span><span class="mono muted">res: ' + cpuReserved + '/' + hw.cpu.logicalCores + 'c</span></div>' +
      '<div class="bar-bg"><div class="bar-fill" style="width:' + hw.cpu.utilizationPct + '%; background:var(--ok);"></div><div class="bar-quota" style="width:' + cpuQuotaPct + '%;"></div></div>' +
      '<div class="core-grid">' + (hw.cpu.perCorePct || []).slice(0, 16).map(p => '<div class="core-cell" title="' + p + '%"><div class="core-fill" style="height:' + p + '%;"></div></div>').join('') + '</div>' +
      sparkSvg(hist.map(h => h.cpuPct), 100, '#34d399') +
    '</div></div>'
  );

  // RAM card
  const ramReserved = usedByRes['ram']?.amount || 0;
  const ramQuotaPct = Math.min(100, Math.round((ramReserved / Math.max(1, hw.ram.totalMb)) * 100));
  cards.push(
    '<div class="card"><div class="card-body">' +
      '<div class="row-flex" style="justify-content:space-between;"><strong>Memória RAM</strong><span class="badge warn">reservável: ' + Math.round(hw.ram.reservableMb/1024*10)/10 + 'GB</span></div>' +
      '<div class="row-flex" style="justify-content:space-between; margin-top:6px;"><span class="big-val">' + hw.ram.utilizationPct + '%</span><span class="mono muted">' + Math.round(hw.ram.usedMb/1024*10)/10 + '/' + Math.round(hw.ram.totalMb/1024*10)/10 + ' GB</span></div>' +
      '<div class="bar-bg"><div class="bar-fill" style="width:' + hw.ram.utilizationPct + '%; background:' + (hw.ram.utilizationPct > 85 ? 'var(--err)' : 'var(--cc)') + ';"></div><div class="bar-quota" style="width:' + ramQuotaPct + '%;"></div></div>' +
      '<div style="font-size:11px;">Orçamento reservado no Nexus: <strong class="mono">' + Math.round(ramReserved/1024*10)/10 + ' GB</strong></div>' +
      sparkSvg(hist.map(h => h.ramPct), 100, '#f59e0b') +
    '</div></div>'
  );

  // Network & Disk card
  cards.push(
    '<div class="card"><div class="card-body">' +
      '<div class="row-flex" style="justify-content:space-between;"><strong>Rede &amp; Disco</strong><span class="badge cli">live</span></div>' +
      '<div class="row-flex" style="justify-content:space-between; margin-top:6px;"><span class="big-val">' + hw.network.rxMbps + ' <span style="font-size:12px;" class="muted">↓Mbps</span></span><span class="mono muted">' + hw.network.txMbps + ' ↑Mbps</span></div>' +
      sparkSvg(hist.map(h => h.rxMbps + h.txMbps), 50, '#c084fc') +
      '<div style="margin-top:8px; font-size:11px;">Disco livre: <strong class="mono">' + hw.disk.freeGb + ' GB</strong> / ' + hw.disk.totalGb + ' GB (' + hw.disk.utilizationPct + '%)</div>' +
      '<div class="bar-bg"><div class="bar-fill" style="width:' + hw.disk.utilizationPct + '%; background:#c084fc;"></div></div>' +
    '</div></div>'
  );

  document.getElementById('hwGrid').innerHTML = cards.join('');

  // Gantt Timeline
  const winStart = now - 60 * 60 * 1000;
  const winEnd = winStart + ganttHours * 3600 * 1000;
  const nowPct = ((now - winStart) / (winEnd - winStart)) * 100;
  const lanes = [
    ...(hw.gpus || []).map(g => ({ id: g.id, label: g.label })),
    { id: 'ram', label: 'RAM' },
    { id: 'cpu', label: 'CPU' },
    { id: 'net', label: 'Rede' },
  ];
  document.getElementById('ganttContainer').innerHTML = lanes.map(lane => {
    const blocks = [];
    for (const r of resList) {
      let arr = []; try { arr = JSON.parse(r.resources_json || '[]'); } catch {}
      if (!arr.some(x => x.resource === lane.id)) continue;
      if (r.end_at <= winStart || r.start_at >= winEnd) continue;
      const left = Math.max(0, ((r.start_at - winStart) / (winEnd - winStart)) * 100);
      const right = Math.min(100, ((r.end_at - winStart) / (winEnd - winStart)) * 100);
      const width = Math.max(1.2, right - left);
      const isUser = r.owner_type === 'user';
      const bg = teamColor(r.team_name, isUser);
      const label = (isUser ? '👤 ' : '') + r.team_name + (r.status === 'in_use' ? ' ●' : '');
      const title = label + ' (' + fmtTime(r.start_at) + ' - ' + fmtTime(r.end_at) + ') ' + (r.reason || '');
      blocks.push('<div class="gantt-block" title="' + esc(title) + '" style="left:' + left.toFixed(2) + '%; width:' + width.toFixed(2) + '%; background:' + bg + ';">' + esc(label) + '</div>');
    }
    return '<div class="gantt-lane"><div class="gantt-label">' + esc(lane.label) + '</div><div class="gantt-track"><div class="gantt-now" style="left:' + nowPct.toFixed(2) + '%;"></div>' + blocks.join('') + '</div></div>';
  }).join('');

  // Reservations Table
  document.getElementById('cntRes').textContent = resList.length;
  document.querySelector('#resTable tbody').innerHTML = resList.length === 0
    ? '<tr><td colspan="7" class="muted">Nenhuma reserva ativa ou agendada.</td></tr>'
    : resList.map(r =>
        '<tr>' +
          '<td class="mono muted">#' + esc(r.id) + '</td>' +
          '<td>' + esc(fmtRes(r.resources_json)) + '</td>' +
          '<td class="mono">' + fmtTime(r.start_at) + ' &rarr; ' + fmtTime(r.end_at) + '</td>' +
          '<td>' + (r.owner_type === 'user' ? '<span class="badge user">USUÁRIO</span>' : '<span class="badge agy">' + esc(r.team_name) + '</span> <span class="mono muted">' + esc(r.session_id) + '</span>') + '</td>' +
          '<td><span class="badge ' + (r.status === 'in_use' ? 'ok' : 'warn') + '">' + esc(r.status) + '</span></td>' +
          '<td>' + esc(r.reason || '-') + '</td>' +
          '<td><button class="danger" onclick="cancelRes(\'' + esc(r.id) + '\')">Liberar</button></td>' +
        '</tr>'
      ).join('');

  // Profiles Table
  const profs = data.profiles || [];
  document.getElementById('cntProfiles').textContent = profs.length;
  document.querySelector('#profTable tbody').innerHTML = profs.length === 0
    ? '<tr><td colspan="6" class="muted">Nenhum perfil declarado.</td></tr>'
    : profs.map(p => '<tr><td>' + esc(p.team_name) + '</td><td class="mono">' + esc(p.session_id) + '</td><td><span class="badge agy">' + esc(p.gpu_req) + '</span></td><td>' + (p.ram_mb || 0) + 'MB</td><td>' + (p.cpu_cores || 0) + 'c</td><td>' + (p.net_pct || 0) + '%</td></tr>').join('');

  // Teams List + cross-team dropdown
  const teams = data.teams || [];
  document.getElementById('cntTeams').textContent = teams.length;
  document.getElementById('teamsList').innerHTML = teams.length === 0
    ? '<div class="muted">Nenhum time ativo.</div>'
    : teams.map(t =>
        '<div class="item"><div class="row-flex" style="justify-content:space-between;"><strong>team:' + esc(t.team_name) + '</strong><span class="muted mono">' + t.sessions.length + ' sessões</span></div>' +
        '<div class="muted mono" style="font-size:10px;">' + esc(t.repo_root) + '</div>' +
        '<div style="margin-top:4px;">' + t.sessions.map(s => '<span class="badge ' + (s.engine === 'antigravity' ? 'agy' : 'claude') + '">' + esc(s.id) + '</span>').join('') + '</div></div>'
      ).join('');

  const teamSel = document.getElementById('msgTargetTeam');
  const prevVal = teamSel.value;
  teamSel.innerHTML = teams.map(t => '<option value="' + esc(t.team_name) + '">' + esc(t.team_name) + '</option>').join('');
  if (prevVal && teams.some(t => t.team_name === prevVal)) teamSel.value = prevVal;

  // Cross-team & Open-team messages
  const cMsgs = data.cross_messages || [];
  document.getElementById('cntCrossMsgs').textContent = cMsgs.length;
  document.getElementById('crossMsgsList').innerHTML = cMsgs.length === 0
    ? '<div class="muted">Nenhuma mensagem cross-team ou open-team ainda.</div>'
    : cMsgs.map(m =>
        '<div class="item">' +
          '<div><span class="badge ' + (m.scope === 'open-team' ? 'warn' : 'agy') + '">' + esc(m.scope) + '</span> <strong>' + esc(m.from_team || m.from_session) + '</strong> &rarr; <span class="mono">' + esc(m.to_team || m.to_session) + '</span></div>' +
          '<div style="margin-top:2px;">' + esc(m.summary) + '</div>' +
        '</div>'
      ).join('');
}

async function loadRepos() {
  const data = await fetch('/api/repos').then(r => r.json());
  const repos = data.repos || [];
  const sel = document.getElementById('repoSelect');
  sel.innerHTML = repos.length
    ? repos.map(r => '<option value="' + esc(r.repo_key) + '">' + esc(r.team_name || r.repo_key) + ' (' + r.session_count + ')</option>').join('')
    : '<option value="">Nenhum repositório</option>';
  if (!activeRepo && repos.length) activeRepo = repos[0].repo_key;
  if (activeRepo) sel.value = activeRepo;
}

async function refreshRepo() {
  if (!activeRepo) await loadRepos();
  if (!activeRepo) return;
  const s = await fetch('/api/snapshot?repo_key=' + encodeURIComponent(activeRepo)).then(r => r.json());
  document.getElementById('cntSessions').textContent = (s.sessions || []).length;
  document.getElementById('sessionsList').innerHTML = (s.sessions || []).map(x =>
    '<div class="item"><span class="badge ' + (x.engine === 'antigravity' ? 'agy' : 'claude') + '">' + esc(x.engine) + '</span> <strong class="mono">' + esc(x.id) + '</strong>' + (x.paired_with ? ' <span class="badge ok">paired:' + esc(x.paired_with) + '</span>' : '') + '</div>'
  ).join('') || '<div class="muted">Vazio.</div>';
  document.getElementById('cntLocks').textContent = (s.locks || []).length;
  document.getElementById('locksList').innerHTML = (s.locks || []).map(l => '<div class="item mono">' + esc(l.pattern) + ' @ ' + esc(l.session_id) + '</div>').join('') || '<div class="muted">Vazio.</div>';
  document.getElementById('cntCtx').textContent = (s.contexts || []).length;
  document.getElementById('ctxList').innerHTML = (s.contexts || []).map(c => '<div class="item"><strong>' + esc(c.key) + '</strong> v' + c.version + '</div>').join('') || '<div class="muted">Vazio.</div>';
  document.getElementById('cntTasks').textContent = (s.tasks || []).length;
  document.getElementById('tasksList').innerHTML = (s.tasks || []).map(t => '<div class="item"><span class="badge ok">' + esc(t.status) + '</span> #' + esc(t.id) + ' ' + esc(t.title) + '</div>').join('') || '<div class="muted">Vazio.</div>';
  document.getElementById('cntMessages').textContent = (s.messages || []).length;
  document.getElementById('messagesList').innerHTML = (s.messages || []).map(m => '<div class="item"><span class="badge cli">' + esc(m.type) + '</span> <strong>' + esc(m.from_session) + '</strong> &rarr; ' + esc(m.to_session) + ': ' + esc(m.summary) + '</div>').join('') || '<div class="muted">Vazio.</div>';
}

async function cancelRes(id) {
  const res = await fetch('/api/ui/cancel-reservation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ui-csrf': CSRF },
    body: JSON.stringify({ id }),
  }).then(r => r.json());
  if (res.ok) { showToast('Reserva #' + id + ' liberada.'); refreshMachine(); }
  else showToast(res.error || 'Erro', true);
}
window.cancelRes = cancelRes;

document.getElementById('tabMachine').onclick = () => {
  mode = 'machine';
  document.getElementById('tabMachine').classList.add('active');
  document.getElementById('tabRepo').classList.remove('active');
  document.getElementById('viewMachine').classList.remove('hidden');
  document.getElementById('viewRepo').classList.add('hidden');
  document.getElementById('repoSelect').classList.add('hidden');
  refreshMachine();
};
document.getElementById('tabRepo').onclick = async () => {
  mode = 'repo';
  document.getElementById('tabRepo').classList.add('active');
  document.getElementById('tabMachine').classList.remove('active');
  document.getElementById('viewRepo').classList.remove('hidden');
  document.getElementById('viewMachine').classList.add('hidden');
  document.getElementById('repoSelect').classList.remove('hidden');
  await loadRepos();
  refreshRepo();
};
document.getElementById('repoSelect').onchange = (e) => { activeRepo = e.target.value; refreshRepo(); };
document.getElementById('refreshBtn').onclick = () => mode === 'machine' ? refreshMachine() : refreshRepo();
document.getElementById('usrPreset').onchange = (e) => {
  document.getElementById('usrResources').classList.toggle('hidden', e.target.value !== 'custom');
};
document.getElementById('msgScope').onchange = (e) => {
  document.getElementById('msgTargetTeam').classList.toggle('hidden', e.target.value !== 'cross-team');
};
document.querySelectorAll('[data-zoom]').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('[data-zoom]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    ganttHours = Number(btn.dataset.zoom);
    refreshMachine();
  };
});

document.getElementById('userReserveForm').onsubmit = async (e) => {
  e.preventDefault();
  const preset = document.getElementById('usrPreset').value;
  const resources = document.getElementById('usrResources').value.split(',').map(s => s.trim()).filter(Boolean);
  const res = await fetch('/api/ui/reserve-user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ui-csrf': CSRF },
    body: JSON.stringify({
      preset,
      resources,
      startAt: document.getElementById('usrStart').value,
      durationMin: Number(document.getElementById('usrDuration').value) || 120,
      reason: document.getElementById('usrReason').value || 'Jogando / Uso pessoal',
    }),
  }).then(r => r.json());
  if (res.ok) {
    showToast('Reserva de Usuário #' + res.result.reservation.id + ' criada! Turnos afetados: ' + res.result.shifted.length);
    refreshMachine();
  } else {
    showToast(res.error || 'Erro ao reservar', true);
  }
};

document.getElementById('uiMsgForm').onsubmit = async (e) => {
  e.preventDefault();
  const scope = document.getElementById('msgScope').value;
  const targetTeam = document.getElementById('msgTargetTeam').value;
  const res = await fetch('/api/ui/send-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ui-csrf': CSRF },
    body: JSON.stringify({
      scope,
      targetTeam: scope === 'cross-team' ? targetTeam : null,
      priority: document.getElementById('msgPriority').value,
      summary: document.getElementById('msgSummary').value,
    }),
  }).then(r => r.json());
  if (res.ok) {
    document.getElementById('msgSummary').value = '';
    showToast('Mensagem ' + scope + ' enviada!');
    refreshMachine();
  } else {
    showToast(res.error || 'Erro ao enviar', true);
  }
};

function connectSse() {
  if (sse) sse.close();
  sse = new EventSource('/events?repo_key=__machine__');
  sse.onopen = () => document.getElementById('liveDot').classList.remove('offline');
  sse.onerror = () => document.getElementById('liveDot').classList.add('offline');
  sse.onmessage = () => mode === 'machine' ? refreshMachine() : refreshRepo();
}

(async () => {
  await loadRepos();
  await refreshMachine();
  connectSse();
  setInterval(() => mode === 'machine' ? refreshMachine() : refreshRepo(), 3000);
})();
</script>
</body>
</html>`;
}
