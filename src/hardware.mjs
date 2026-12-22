import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const DEFAULT_CACHE_MS = 2000;

function round1(val) {
  return Math.round((Number(val) || 0) * 10) / 10;
}

function parseNumber(val, fallback = 0) {
  const n = parseFloat(String(val ?? '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function sumCpuTicks(cpus) {
  return cpus.map((c) => {
    const t = c.times;
    const total = t.user + t.nice + t.sys + t.idle + t.irq;
    return { idle: t.idle, total };
  });
}

function readNetworkBytes() {
  try {
    if (process.platform === 'linux' && fs.existsSync('/proc/net/dev')) {
      const content = fs.readFileSync('/proc/net/dev', 'utf8');
      let rx = 0;
      let tx = 0;
      for (const line of content.split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        const iface = line.slice(0, colon).trim();
        if (!iface || iface === 'lo') continue;
        const cols = line.slice(colon + 1).trim().split(/\s+/);
        if (cols.length >= 9) {
          rx += Number(cols[0]) || 0;
          tx += Number(cols[8]) || 0;
        }
      }
      return { rxBytes: rx, txBytes: tx, supported: true };
    }

    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-e'], {
        encoding: 'utf8',
        timeout: 1200,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      // Matches localized English ("Bytes") and Portuguese ("Bytes") header rows
      const match = out.match(/^\s*Bytes\s+(\d+)\s+(\d+)/im);
      if (match) {
        return {
          rxBytes: Number(match[1]) || 0,
          txBytes: Number(match[2]) || 0,
          supported: true,
        };
      }
    }
  } catch {
    // Non-fatal fallback
  }
  return { rxBytes: 0, txBytes: 0, supported: false };
}

function probeDisk() {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(process.cwd());
      const totalBytes = st.bsize * st.blocks;
      const freeBytes = st.bsize * st.bavail;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        totalGb: round1(totalBytes / 1073741824),
        usedGb: round1(usedBytes / 1073741824),
        freeGb: round1(freeBytes / 1073741824),
        utilizationPct: totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0,
      };
    }
  } catch {
    // ignore
  }
  return { totalGb: 0, usedGb: 0, freeGb: 0, utilizationPct: 0 };
}

function probeNvidiaSmi() {
  try {
    const gpuCsv = execFileSync(
      'nvidia-smi',
      [
        '--query-gpu=index,uuid,name,pci.bus_id,memory.total,memory.used,memory.free,utilization.gpu,utilization.memory,temperature.gpu,power.draw,power.limit',
        '--format=csv,noheader,nounits',
      ],
      {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );

    const uuidToProcs = new Map();
    try {
      const procCsv = execFileSync(
        'nvidia-smi',
        ['--query-compute-apps=gpu_uuid,pid,process_name,used_memory', '--format=csv,noheader,nounits'],
        {
          encoding: 'utf8',
          timeout: 1200,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      for (const line of procCsv.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(',').map((s) => s.trim());
        if (parts.length < 4) continue;
        const [uuid, pid, procName, usedMem] = parts;
        if (!uuidToProcs.has(uuid)) uuidToProcs.set(uuid, []);
        uuidToProcs.get(uuid).push({
          pid: Number(pid) || 0,
          name: procName,
          usedMemoryMb: parseNumber(usedMem, 0),
        });
      }
    } catch {
      // Optional compute process query
    }

    const gpus = [];
    for (const line of gpuCsv.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(',').map((s) => s.trim());
      if (parts.length < 10) continue;
      const index = Number(parts[0]) || 0;
      const uuid = parts[1];
      const name = parts[2];
      const pciBusId = parts[3];
      const memoryTotalMb = parseNumber(parts[4], 0);
      const memoryUsedMb = parseNumber(parts[5], 0);
      const memoryFreeMb = parseNumber(parts[6], Math.max(0, memoryTotalMb - memoryUsedMb));
      const utilizationPct = parseNumber(parts[7], 0);
      const memoryUtilPct = parseNumber(parts[8], 0);
      const temperatureC = parseNumber(parts[9], 0);
      const powerDrawW = parseNumber(parts[10], 0);
      const powerLimitW = parseNumber(parts[11], 0);
      const processes = uuidToProcs.get(uuid) || [];

      gpus.push({
        id: `gpu:${index}`,
        index,
        label: `GPU ${index + 1} (cuda:${index})`,
        uuid,
        name,
        pciBusId,
        memoryTotalMb,
        memoryUsedMb,
        memoryFreeMb,
        utilizationPct,
        memoryUtilPct,
        temperatureC,
        powerDrawW,
        powerLimitW,
        processes,
        simulated: false,
      });
    }

    return gpus;
  } catch {
    return null;
  }
}

function makeSimulatedGpu(index) {
  return {
    id: `gpu:${index}`,
    index,
    label: `GPU ${index + 1} (cuda:${index})`,
    uuid: `sim-gpu-${index}`,
    name: `Virtual GPU ${index + 1}`,
    pciBusId: `0${index + 1}:00.0`,
    memoryTotalMb: 24576,
    memoryUsedMb: 0,
    memoryFreeMb: 24576,
    utilizationPct: 0,
    memoryUtilPct: 0,
    temperatureC: 35,
    powerDrawW: 0,
    powerLimitW: 350,
    processes: [],
    simulated: true,
  };
}

export class HardwareMonitor {
  constructor({ cacheMs = DEFAULT_CACHE_MS, historyLimit = 30 } = {}) {
    this.cacheMs = cacheMs;
    this.historyLimit = historyLimit;
    this._cached = null;
    this._cachedAt = 0;
    this._prevCpu = sumCpuTicks(os.cpus());
    this._prevNet = null;
    this._prevNetAt = 0;
    this.history = [];
  }

  /**
   * Compute schedulable machine resource capacities honoring env overrides.
   */
  getCapacities({ force = false } = {}) {
    const snap = this.getSnapshot({ force });
    return {
      gpuCount: snap.gpus.length,
      gpuIds: snap.gpus.map((g) => g.id),
      ramTotalMb: snap.ram.totalMb,
      ramReservableMb: snap.ram.reservableMb,
      cpuCores: snap.cpu.logicalCores,
      netCapacityPct: 100,
      diskCapacityPct: 100,
    };
  }

  /**
   * Read full machine telemetry snapshot (cached for `cacheMs` ms).
   */
  getSnapshot({ force = false, recordHistory = false } = {}) {
    const now = Date.now();
    if (!force && this._cached && (now - this._cachedAt) < this.cacheMs) {
      return this._cached;
    }

    // 1. CPU delta calculation
    const cpus = os.cpus();
    const curCpu = sumCpuTicks(cpus);
    const perCorePct = [];
    let totalIdleDelta = 0;
    let totalTickDelta = 0;

    for (let i = 0; i < curCpu.length; i++) {
      const prev = this._prevCpu[i] || curCpu[i];
      const idleDelta = Math.max(0, curCpu[i].idle - prev.idle);
      const tickDelta = Math.max(0, curCpu[i].total - prev.total);
      totalIdleDelta += idleDelta;
      totalTickDelta += tickDelta;
      const pct = tickDelta > 0 ? round1(((tickDelta - idleDelta) / tickDelta) * 100) : 0;
      perCorePct.push(pct);
    }
    this._prevCpu = curCpu;

    const cpuUtilPct = totalTickDelta > 0
      ? round1(((totalTickDelta - totalIdleDelta) / totalTickDelta) * 100)
      : round1(Math.min(100, ((os.loadavg?.()[0] || 0) / Math.max(1, cpus.length)) * 100));

    // 2. RAM telemetry & reservable budget
    const totalMemMb = Math.round(os.totalmem() / 1048576);
    const freeMemMb = Math.round(os.freemem() / 1048576);
    const usedMemMb = Math.max(0, totalMemMb - freeMemMb);
    const envRam = Number(process.env.AGY_BRIDGE_RAM_RESERVABLE_MB || 0);
    const reservableMb = envRam > 0
      ? Math.round(envRam)
      : Math.max(1024, Math.floor(totalMemMb - Math.max(2048, totalMemMb * 0.15)));

    // 3. Disk telemetry
    const disk = probeDisk();

    // 4. Network delta telemetry
    const netRaw = readNetworkBytes();
    let rxMbps = 0;
    let txMbps = 0;
    let rxMBps = 0;
    let txMBps = 0;
    if (netRaw.supported && this._prevNet && this._prevNetAt > 0) {
      const elapsedSec = Math.max(0.1, (now - this._prevNetAt) / 1000);
      const rxDelta = Math.max(0, netRaw.rxBytes - this._prevNet.rxBytes);
      const txDelta = Math.max(0, netRaw.txBytes - this._prevNet.txBytes);
      rxMBps = round1(rxDelta / 1048576 / elapsedSec);
      txMBps = round1(txDelta / 1048576 / elapsedSec);
      rxMbps = round1((rxDelta * 8) / 1000000 / elapsedSec);
      txMbps = round1((txDelta * 8) / 1000000 / elapsedSec);
    }
    if (netRaw.supported) {
      this._prevNet = netRaw;
      this._prevNetAt = now;
    }

    // 5. GPU telemetry + topology override
    const physicalGpus = probeNvidiaSmi();
    const envGpuCount = Number(process.env.AGY_BRIDGE_GPU_COUNT || 0);
    let gpus = physicalGpus ? [...physicalGpus] : [];
    const physicalDetected = Boolean(physicalGpus && physicalGpus.length > 0);

    if (envGpuCount > 0) {
      if (gpus.length > envGpuCount) {
        gpus = gpus.slice(0, envGpuCount);
      } else {
        while (gpus.length < envGpuCount) {
          gpus.push(makeSimulatedGpu(gpus.length));
        }
      }
    } else if (!physicalDetected) {
      // Headless fallback: 2 virtual schedulable GPUs clearly marked as simulated
      gpus = [makeSimulatedGpu(0), makeSimulatedGpu(1)];
    }

    const snap = {
      timestamp: now,
      platform: os.platform(),
      hostname: os.hostname(),
      uptimeSec: Math.round(os.uptime()),
      physicalGpuDetected: physicalDetected,
      cpu: {
        model: cpus[0]?.model || 'CPU',
        logicalCores: cpus.length,
        utilizationPct: cpuUtilPct,
        perCorePct,
      },
      ram: {
        totalMb: totalMemMb,
        usedMb: usedMemMb,
        freeMb: freeMemMb,
        utilizationPct: totalMemMb > 0 ? round1((usedMemMb / totalMemMb) * 100) : 0,
        reservableMb,
      },
      disk,
      network: {
        supported: netRaw.supported,
        rxBytes: netRaw.rxBytes,
        txBytes: netRaw.txBytes,
        rxMbps,
        txMbps,
        rxMBps,
        txMBps,
      },
      gpus,
    };

    this._cached = snap;
    this._cachedAt = now;

    if (recordHistory) {
      this.recordHistoryPoint(snap);
    }
    return snap;
  }

  recordHistoryPoint(snap = this._cached) {
    if (!snap) return;
    const avgGpuUtil = snap.gpus.length
      ? round1(snap.gpus.reduce((sum, g) => sum + g.utilizationPct, 0) / snap.gpus.length)
      : 0;
    this.history.push({
      ts: snap.timestamp,
      cpuPct: snap.cpu.utilizationPct,
      ramPct: snap.ram.utilizationPct,
      gpuAvgPct: avgGpuUtil,
      rxMbps: snap.network.rxMbps,
      txMbps: snap.network.txMbps,
      gpus: snap.gpus.map((g) => ({
        id: g.id,
        utilPct: g.utilizationPct,
        vramPct: g.memoryTotalMb > 0 ? round1((g.memoryUsedMb / g.memoryTotalMb) * 100) : 0,
        tempC: g.temperatureC,
      })),
    });
    if (this.history.length > this.historyLimit) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }
  }

  getHistory() {
    return this.history;
  }
}

/**
 * Determine whether a GPU appears idle enough for Rule 8 abandoned-reservation cleanup.
 * Windows WDDM desktop normally holds ~400-800 MiB VRAM on GPU 0.
 */
export function isGpuIdleForSweep(gpu) {
  if (!gpu || gpu.simulated) return true;
  const maxIdleVram = Math.max(1200, Math.round((gpu.memoryTotalMb || 4096) * 0.25));
  return gpu.utilizationPct < 20 && gpu.memoryUsedMb <= maxIdleVram;
}
