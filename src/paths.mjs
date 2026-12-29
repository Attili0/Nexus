import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const BRIDGE_DIR_NAME = '.agent-bridge';
export const DEFAULT_PORT = 7899;
/** Versão do Nexus. A única fonte é o `package.json`. */
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/**
 * Normalize a filesystem path to forward slashes without trailing slash.
 */
export function normalizePosixPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let p = path.resolve(inputPath).replace(/\\/g, '/');
  if (p.length > 1 && p.endsWith('/')) {
    // Keep "C:/" on Windows, strip trailing slash elsewhere
    if (!/^[A-Za-z]:\/$/.test(p)) {
      p = p.replace(/\/+$/, '');
    }
  }
  return p;
}

/**
 * Return canonical path string used for equality/hashing across processes.
 * On Windows, drive letters and paths are case-insensitive.
 */
export function canonicalizePath(inputPath) {
  if (!inputPath) return '';
  let resolved = inputPath;
  try {
    resolved = fs.realpathSync.native(path.resolve(inputPath));
  } catch {
    resolved = path.resolve(inputPath);
  }
  const posix = normalizePosixPath(resolved);
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

/**
 * Return global bridge data directory (honors AGY_CLAUDE_BRIDGE_HOME for isolation).
 */
export function getBridgeDataDir() {
  const custom = process.env.AGY_CLAUDE_BRIDGE_HOME;
  if (custom && custom.trim()) {
    return path.resolve(custom.trim());
  }
  return path.join(os.homedir(), '.agy-claude-bridge');
}

export function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  return dirPath;
}

export function getDbPath() {
  const dir = ensureDir(getBridgeDataDir());
  return path.join(dir, 'bridge.db');
}

export function getDaemonInfoPath() {
  const dir = ensureDir(getBridgeDataDir());
  return path.join(dir, 'daemon.json');
}

export function getRepoBridgeDir(repoRoot) {
  return path.join(repoRoot, BRIDGE_DIR_NAME);
}

export function getSignalsDir(repoRoot) {
  return path.join(getRepoBridgeDir(repoRoot), 'signals');
}

export function getArtifactsDir(repoRoot) {
  return path.join(getRepoBridgeDir(repoRoot), 'artifacts');
}

export function getLocksSnapshotPath(repoRoot) {
  return path.join(getRepoBridgeDir(repoRoot), 'locks.json');
}

export function getWakeFilePath(repoRoot, sessionId) {
  return path.join(getSignalsDir(repoRoot), `${sanitizeFileSegment(sessionId)}.wake`);
}

export function getSeenFilePath(repoRoot, sessionId) {
  return path.join(getSignalsDir(repoRoot), `${sanitizeFileSegment(sessionId)}.seen`);
}

/** Onde fica o registro da pasta atual da sessão; os hooks o leem sem abrir o SQLite. */
export function getSessionHomePath(dbPath, sessionId) {
  return path.join(path.dirname(dbPath || getDbPath()), 'homes', `${sanitizeFileSegment(sessionId)}.json`);
}

export function readSessionHome(dbPath, sessionId) {
  try {
    return JSON.parse(fs.readFileSync(getSessionHomePath(dbPath, sessionId), 'utf8')).repo_root || null;
  } catch {
    return null;
  }
}

/** Sem Git, a pasta acima ou abaixo do projeto da sessão não é outro projeto. */
export function isSameProject(repo, homeRoot) {
  if (repo.isGitRepo || !homeRoot) return false;
  const home = canonicalizePath(homeRoot);
  return repo.canonical.startsWith(`${home}/`) || home.startsWith(`${repo.canonical}/`);
}

export function getStateFilePath(repoRoot, sessionId) {
  return path.join(getSignalsDir(repoRoot), `${sanitizeFileSegment(sessionId)}.state.json`);
}

export function sanitizeFileSegment(raw) {
  return String(raw || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
}

/**
 * Resolve nearest git repository root using pure filesystem traversal
 * (zero subprocess spawn latency on hot-path hooks).
 * Supports regular `.git` directories and `.git` worktree files.
 */
export function findGitRoot(startPath) {
  let current;
  try {
    const resolved = path.resolve(startPath || process.cwd());
    if (fs.existsSync(resolved)) {
      const stat = fs.statSync(resolved);
      current = stat.isDirectory() ? resolved : path.dirname(resolved);
    } else {
      current = resolved;
    }
  } catch {
    current = path.resolve(startPath || process.cwd());
  }

  let prev = '';
  while (current && current !== prev) {
    const gitMarker = path.join(current, '.git');
    if (fs.existsSync(gitMarker)) {
      return current;
    }
    prev = current;
    current = path.dirname(current);
  }
  return null;
}

/**
 * Resolve repository metadata for any working directory or explicit path.
 */
export function resolveRepoInfo(cwdOrPath) {
  const input = cwdOrPath && String(cwdOrPath).trim() ? String(cwdOrPath).trim() : process.cwd();
  const resolvedInput = path.resolve(input);
  let baseDir = resolvedInput;
  try {
    if (fs.existsSync(resolvedInput) && !fs.statSync(resolvedInput).isDirectory()) {
      baseDir = path.dirname(resolvedInput);
    }
  } catch {
    // keep resolvedInput
  }

  const gitRoot = findGitRoot(baseDir);
  const rootRaw = gitRoot || baseDir;
  let rootReal = rootRaw;
  try {
    rootReal = fs.realpathSync.native(rootRaw);
  } catch {
    rootReal = rootRaw;
  }

  const repoRoot = normalizePosixPath(rootReal);
  const canonical = canonicalizePath(rootReal);
  const baseName = path.basename(repoRoot) || 'repo';
  const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'repo';
  const hash = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 12);

  return {
    repoRoot,
    repoRootNative: rootReal,
    canonical,
    repoKey: `${slug}-${hash}`,
    isGitRepo: Boolean(gitRoot),
  };
}

/**
 * Ensure `<repoRoot>/.git/info/exclude` ignores `.agent-bridge/` so git status stays clean
 * without touching tracked `.gitignore`.
 */
export function ensureGitExclude(repoRoot) {
  try {
    const gitPath = path.join(repoRoot, '.git');
    if (!fs.existsSync(gitPath)) return false;

    let gitDir = gitPath;
    const stat = fs.statSync(gitPath);
    if (stat.isFile()) {
      // Git worktree or submodule: "gitdir: <path>"
      const content = fs.readFileSync(gitPath, 'utf8').trim();
      const match = content.match(/^gitdir:\s*(.+)$/im);
      if (!match) return false;
      gitDir = path.resolve(repoRoot, match[1].trim());
    }

    const infoDir = path.join(gitDir, 'info');
    if (!fs.existsSync(infoDir)) {
      fs.mkdirSync(infoDir, { recursive: true });
    }
    const excludeFile = path.join(infoDir, 'exclude');
    const entry = `${BRIDGE_DIR_NAME}/`;
    let existing = '';
    if (fs.existsSync(excludeFile)) {
      existing = fs.readFileSync(excludeFile, 'utf8');
      const lines = existing.split(/\r?\n/).map((l) => l.trim());
      if (lines.includes(entry) || lines.includes(BRIDGE_DIR_NAME)) {
        return true;
      }
    }
    const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(excludeFile, `${existing}${sep}${entry}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Convert an absolute or relative file path inside repoRoot to a normalized
 * repo-relative POSIX path for consistent cross-agent lock matching.
 */
export function toRepoRelativePath(repoRoot, filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const trimmed = filePath.trim().replace(/\\/g, '/');
  if (!trimmed) return '';

  const isAbs = path.isAbsolute(filePath) || /^[A-Za-z]:\//.test(trimmed);
  let rel;
  if (isAbs) {
    const rootCanon = normalizePosixPath(repoRoot);
    const fileCanon = normalizePosixPath(filePath);
    const rComp = process.platform === 'win32' ? rootCanon.toLowerCase() : rootCanon;
    const fComp = process.platform === 'win32' ? fileCanon.toLowerCase() : fileCanon;
    if (fComp === rComp) {
      return '';
    }
    if (fComp.startsWith(rComp.endsWith('/') ? rComp : `${rComp}/`)) {
      rel = fileCanon.slice(rootCanon.endsWith('/') ? rootCanon.length : rootCanon.length + 1);
    } else {
      return fileCanon; // outside repo
    }
  } else {
    rel = trimmed.replace(/^\.\//, '');
  }

  return rel.replace(/\/{2,}/g, '/').replace(/^\/+/, '');
}

/**
 * Match a normalized repo-relative target path against a lock pattern.
 * Supports exact files, directory prefixes (trailing `/` or folder match), and simple `*` / `**` globs.
 */
export function matchesLockPattern(targetRel, patternRaw) {
  const targetNorm = (process.platform === 'win32' ? targetRel.toLowerCase() : targetRel).replace(/\\/g, '/').replace(/^\/+/, '');
  const patternNorm = (process.platform === 'win32' ? patternRaw.toLowerCase() : patternRaw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

  if (!targetNorm || !patternNorm) return false;
  if (targetNorm === patternNorm) return true;

  // Directory prefix match: "src/auth/" or "src/auth"
  const dirPrefix = patternNorm.endsWith('/') ? patternNorm : `${patternNorm}/`;
  if (!patternNorm.includes('*') && targetNorm.startsWith(dirPrefix)) {
    return true;
  }

  // Glob match (* and **)
  if (patternNorm.includes('*')) {
    const escaped = patternNorm
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '<<<GLOBSTAR>>>')
      .replace(/\*/g, '[^/]*')
      .replace(/<<<GLOBSTAR>>>/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    return regex.test(targetNorm);
  }

  return false;
}

/**
 * Write JSON atomically using temp file + rename to avoid torn reads by fast-path hooks.
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    // Windows fallback if file briefly locked
    fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/**
 * Safe forward-slash path for embedding inside quoted hook commands on both Windows cmd & POSIX sh.
 */
export function toCommandPath(filePath) {
  return path.resolve(filePath).replace(/\\/g, '/');
}

/**
 * Apaga uma pasta inteira e devolve o que não pôde ser apagado. No Windows, um programa com a pasta
 * aberta (o Antigravity observa a do plugin) impede removê-la, mas não o que está dentro dela.
 */
export function removeTree(dir) {
  if (!fs.existsSync(dir)) return [];
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return [];
  } catch { /* em uso: apaga item por item */ }
  const left = [];
  const attempt = (fn, target) => { try { fn(target); } catch (err) { if (err.code !== 'ENOENT') left.push(target); } };
  const visit = (folder) => {
    let entries = [];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { /* rmdir abaixo decide */ }
    for (const entry of entries) {
      const target = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(target);
      else attempt(fs.unlinkSync, target);
    }
    attempt(fs.rmdirSync, folder);
  };
  visit(dir);
  return left;
}
