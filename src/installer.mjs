import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { outdatedDaemon } from './daemon.mjs';
import { ensureDir, ensureGitExclude, removeTree, resolveRepoInfo, toCommandPath, VERSION } from './paths.mjs';
import { assertSkillFormat, buildSkills, detectSkillFormat, listSkills, removeNexusSkills, renderCatalog, takenSkillPaths, writeSkills } from './skills.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, '..');
const BRIDGE_BIN = path.join(PACKAGE_ROOT, 'bin', 'bridge.mjs');
const TEMPLATES_DIR = path.join(PACKAGE_ROOT, 'templates');

const PLUGIN_NAME = 'agy-claude-bridge';
const CLAUDE_MD_BEGIN = '<!-- BEGIN AGY-CLAUDE-BRIDGE -->';
const CLAUDE_MD_END = '<!-- END AGY-CLAUDE-BRIDGE -->';
const TOML_BEGIN = '# BEGIN AGY-CLAUDE-BRIDGE';
const TOML_END = '# END AGY-CLAUDE-BRIDGE';
const CODEX_HOOK_MARKER = 'hook --engine codex';
const CODEX_TRUST_HINT = 'aprove os hooks com /hooks no Codex e marque o projeto como confiável';

function loadTemplate(name) {
  return fs.readFileSync(path.join(TEMPLATES_DIR, name), 'utf8');
}

function buildHookCommand(engine, event, bridgeBin = BRIDGE_BIN) {
  const cmdBin = toCommandPath(bridgeBin);
  return `node "${cmdBin}" hook --engine ${engine} --event ${event}`;
}

const LISTEN_TIMEOUT_SEC = 86400; // a escuta espera por mensagens até 24 h

function buildAntigravityHooksJson(bridgeBin = BRIDGE_BIN) {
  return {
    [PLUGIN_NAME]: {
      SessionStart: [
        {
          type: 'command',
          command: buildHookCommand('antigravity', 'SessionStart', bridgeBin),
          timeout: 10,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: buildHookCommand('antigravity', 'PreInvocation', bridgeBin),
          timeout: 10,
        },
      ],
      PreToolUse: [
        {
          matcher: 'edit_file|write_file|.*replace.*file.*',
          hooks: [
            {
              type: 'command',
              command: buildHookCommand('antigravity', 'PreToolUse', bridgeBin),
              timeout: 10,
            },
          ],
        },
      ],
      Stop: [
        {
          type: 'command',
          command: buildHookCommand('antigravity', 'Stop', bridgeBin),
          timeout: LISTEN_TIMEOUT_SEC,
        },
      ],
    },
  };
}

function buildClaudeHookEntries(bridgeBin = BRIDGE_BIN) {
  // Em segundo plano; ao sair com código 2, acorda a sessão parada com a mensagem.
  const listen = {
    hooks: [
      {
        type: 'command',
        command: buildHookCommand('claude', 'Listen', bridgeBin),
        asyncRewake: true,
        timeout: LISTEN_TIMEOUT_SEC,
      },
    ],
  };
  return {
    SessionStart: [
      {
        hooks: [
          {
            type: 'command',
            command: buildHookCommand('claude', 'SessionStart', bridgeBin),
            timeout: 10,
          },
        ],
      },
      { matcher: 'startup|resume|clear', ...listen },
    ],
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: 'command',
            command: buildHookCommand('claude', 'UserPromptSubmit', bridgeBin),
            timeout: 10,
          },
        ],
      },
    ],
    PreToolUse: [
      {
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [
          {
            type: 'command',
            command: buildHookCommand('claude', 'PreToolUse', bridgeBin),
            timeout: 10,
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: buildHookCommand('claude', 'PostToolUse', bridgeBin),
            timeout: 10,
          },
        ],
      },
    ],
    Stop: [
      {
        hooks: [
          {
            type: 'command',
            command: buildHookCommand('claude', 'Stop', bridgeBin),
            timeout: 10,
          },
        ],
      },
      listen,
    ],
    SessionEnd: [
      {
        hooks: [
          {
            type: 'command',
            command: buildHookCommand('claude', 'SessionEnd', bridgeBin),
            timeout: 5,
          },
        ],
      },
    ],
  };
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return fallback;
  return JSON.parse(raw);
}

function writeJsonPretty(filePath, data, { backup = false } = {}) {
  ensureDir(path.dirname(filePath));
  if (backup && fs.existsSync(filePath)) {
    const bak = `${filePath}.bak`;
    if (!fs.existsSync(bak)) {
      fs.copyFileSync(filePath, bak);
    }
  }
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function mergeClaudeSettings(settingsPath, bridgeBin, { backup = false } = {}) {
  const settings = readJsonSafe(settingsPath, {});
  if (!settings.hooks || typeof settings.hooks !== 'object') {
    settings.hooks = {};
  }
  const desired = buildClaudeHookEntries(bridgeBin);
  const marker = 'hook --engine claude';

  for (const [eventName, entries] of Object.entries(desired)) {
    const existing = Array.isArray(settings.hooks[eventName]) ? settings.hooks[eventName] : [];
    const filtered = existing.filter((group) => {
      const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
      return !hooks.some((h) => typeof h?.command === 'string' && h.command.includes(marker));
    });
    settings.hooks[eventName] = [...filtered, ...entries];
  }

  writeJsonPretty(settingsPath, settings, { backup });
}

function stripClaudeHooks(settingsPath) {
  if (!fs.existsSync(settingsPath)) return false;
  const settings = readJsonSafe(settingsPath, {});
  if (!settings.hooks || typeof settings.hooks !== 'object') return false;
  const marker = 'hook --engine claude';
  let changed = false;

  for (const eventName of Object.keys(settings.hooks)) {
    const existing = Array.isArray(settings.hooks[eventName]) ? settings.hooks[eventName] : [];
    const filtered = existing.filter((group) => {
      const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
      return !hooks.some((h) => typeof h?.command === 'string' && h.command.includes(marker));
    });
    if (filtered.length !== existing.length) {
      changed = true;
      if (filtered.length === 0) delete settings.hooks[eventName];
      else settings.hooks[eventName] = filtered;
    }
  }
  if (Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
  }
  if (changed) {
    writeJsonPretty(settingsPath, settings);
  }
  return changed;
}

function mergeMcpJson(mcpJsonPath, bridgeBin, { backup = false } = {}) {
  const doc = readJsonSafe(mcpJsonPath, {});
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object') {
    doc.mcpServers = {};
  }
  doc.mcpServers[PLUGIN_NAME] = {
    command: 'node',
    args: [toCommandPath(bridgeBin), 'mcp', '--engine', 'claude'],
  };
  writeJsonPretty(mcpJsonPath, doc, { backup });
}

/** Pastas de skills de um projeto: Claude Code lê a primeira; Codex e Antigravity, a segunda. */
function repoSkillDirs(repoRootNative) {
  return [path.join(repoRootNative, '.claude', 'skills'), path.join(repoRootNative, '.agents', 'skills')];
}

function globalSkillDirs(homeDir) {
  return [
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME, 'skills'),
  ];
}

/** Verificado antes de qualquer escrita: uma skill do usuário nunca é substituída. */
function assertSkillNamesFree(dirs, skills) {
  const taken = dirs.flatMap((dir) => takenSkillPaths(dir, skills.map((s) => s.name)));
  if (taken.length === 0) return;
  const err = new Error(`SKILL_NAME_TAKEN: já existe uma skill sua com nome usado pelo Nexus: ${taken.join(', ')}. Renomeie-a e instale de novo.`);
  err.code = 'SKILL_NAME_TAKEN';
  throw err;
}

/** Remove primeiro: trocar de formato não pode deixar skills do formato anterior. */
function replaceSkills(dirs, skills) {
  for (const dir of dirs) {
    removeNexusSkills(dir);
    writeSkills(dir, skills);
  }
}

/** Formato a instalar no projeto. Havendo instalação global, ela manda e o projeto não ganha cópia. */
function resolveRepoSkillFormat({ skills, repoRootNative, homeDir }) {
  if (skills) assertSkillFormat(skills);
  const global = detectSkillFormat({ homeDir });
  if (!global) {
    return { scope: 'repo', format: skills || detectSkillFormat({ repoRoot: repoRootNative })?.format || 'padrao' };
  }
  if (skills && skills !== global.format) {
    const err = new Error(
      `SKILLS_FORMAT_CONFLICT: a instalação global usa "${global.format}" e as ferramentas dão preferência a ela. ` +
      `Troque o formato global com "install --global --skills ${skills}" ou remova a instalação global.`,
    );
    err.code = 'SKILLS_FORMAT_CONFLICT';
    throw err;
  }
  return global;
}

function buildRuleText(format) {
  return loadTemplate('protocol-rule.md').replace('{{CATALOGO}}', () => renderCatalog(format));
}

function skillsCheck({ repoRootNative = null, homeDir }) {
  const global = detectSkillFormat({ homeDir });
  const repo = repoRootNative && detectSkillFormat({ repoRoot: repoRootNative });
  const fail = (detail) => ({ ok: false, label: 'skills', detail });
  const active = global || repo;
  if (!active) return fail('nenhuma skill do Nexus instalada; rode install');
  if (global && repo && global.format !== repo.format) {
    return fail(`o projeto usa "${repo.format}" e a instalação global usa "${global.format}"; rode install no projeto para ficar com a global`);
  }
  const dirs = global ? globalSkillDirs(homeDir) : repoSkillDirs(repoRootNative);
  const missing = dirs.flatMap((dir) => listSkills(active.format)
    .map((s) => path.join(dir, s.name, 'SKILL.md'))
    .filter((file) => !fs.existsSync(file)));
  if (missing.length > 0) return fail(`faltam: ${missing.join(', ')}`);
  return { ok: true, label: 'skills', detail: `ok — formato ${active.format} (${active.scope === 'global' ? 'global' : 'projeto'})` };
}

function writeAntigravityPlugin(pluginDir, bridgeBin, ruleText) {
  ensureDir(path.join(pluginDir, 'rules'));

  writeJsonPretty(path.join(pluginDir, 'plugin.json'), {
    name: PLUGIN_NAME,
    displayName: 'Nexus Bridge (Antigravity <-> Claude Code)',
    version: VERSION,
    description: 'High-efficiency bidirectional MCP bridge, reactive hook injector, and file-lease guard connecting Antigravity and Claude Code on local repositories.',
  });

  writeJsonPretty(path.join(pluginDir, 'mcp_config.json'), {
    mcpServers: {
      [PLUGIN_NAME]: {
        command: 'node',
        args: [toCommandPath(bridgeBin), 'mcp', '--engine', 'antigravity'],
      },
    },
  });

  writeJsonPretty(path.join(pluginDir, 'hooks.json'), buildAntigravityHooksJson(bridgeBin));
  fs.writeFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), ruleText, 'utf8');
}

function upsertMarkedBlock(filePath, content, { begin = CLAUDE_MD_BEGIN, end = CLAUDE_MD_END, backup = false } = {}) {
  const block = `${begin}\n${content.trim()}\n${end}\n`;
  if (backup && fs.existsSync(filePath) && !fs.existsSync(`${filePath}.bak`)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
  if (!fs.existsSync(filePath)) {
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, block, 'utf8');
    return;
  }
  const existing = fs.readFileSync(filePath, 'utf8');
  const beginIdx = existing.indexOf(begin);
  const endIdx = existing.indexOf(end);
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = existing.slice(0, beginIdx);
    const after = existing.slice(endIdx + end.length).replace(/^\r?\n/, '');
    fs.writeFileSync(filePath, `${before}${block}${after}`, 'utf8');
  } else {
    const sep = existing.endsWith('\n') ? '\n' : '\n\n';
    fs.writeFileSync(filePath, `${existing}${sep}${block}`, 'utf8');
  }
}

function removeMarkedBlock(filePath, { begin = CLAUDE_MD_BEGIN, end = CLAUDE_MD_END } = {}) {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, 'utf8');
  const beginIdx = existing.indexOf(begin);
  const endIdx = existing.indexOf(end);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) return false;
  const before = existing.slice(0, beginIdx).replace(/\r?\n\s*$/, '');
  const after = existing.slice(endIdx + end.length).replace(/^\r?\n+/, '');
  const next = [before, after].filter(Boolean).join('\n\n');
  fs.writeFileSync(filePath, next ? `${next}\n` : '', 'utf8');
  return true;
}

// --- Codex ---------------------------------------------------------------

function tomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function buildCodexTomlBlock(bridgeBin) {
  const args = [toCommandPath(bridgeBin), 'mcp', '--engine', 'codex'].map(tomlString).join(', ');
  return `[mcp_servers.${PLUGIN_NAME}]\ncommand = "node"\nargs = [${args}]`;
}

function buildCodexHookEntries(bridgeBin) {
  const entry = (event, matcher, timeout = 10) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'command', command: buildHookCommand('codex', event, bridgeBin), timeout }],
  });
  return {
    SessionStart: [entry('SessionStart')],
    UserPromptSubmit: [entry('UserPromptSubmit')],
    PreToolUse: [entry('PreToolUse', '^apply_patch$|Edit|Write')],
    PostToolUse: [entry('PostToolUse')], // no matcher = every tool ("*" is not a valid regex)
    Stop: [entry('Stop', null, LISTEN_TIMEOUT_SEC)],
    SessionEnd: [entry('SessionEnd', null, 3)], // o Codex aceita no máximo 3 s
  };
}

const isCodexGroup = (group) => Array.isArray(group?.hooks) && group.hooks.some((h) => String(h?.command || '').includes(CODEX_HOOK_MARKER));

function stripCodexHookGroups(hooks) {
  const out = {};
  for (const [event, groups] of Object.entries(hooks || {})) {
    const kept = Array.isArray(groups) ? groups.filter((g) => !isCodexGroup(g)) : groups;
    if (!Array.isArray(kept) || kept.length > 0) out[event] = kept;
  }
  return out;
}

function mergeCodexHooks(hooksPath, bridgeBin, { backup = false } = {}) {
  const doc = readJsonSafe(hooksPath, {});
  const hooks = stripCodexHookGroups(doc.hooks);
  for (const [event, groups] of Object.entries(buildCodexHookEntries(bridgeBin))) {
    hooks[event] = [...groups, ...(Array.isArray(hooks[event]) ? hooks[event] : [])];
  }
  writeJsonPretty(hooksPath, { ...doc, hooks }, { backup });
}

function stripCodexHooks(hooksPath) {
  if (!fs.existsSync(hooksPath)) return;
  const doc = readJsonSafe(hooksPath, {});
  writeJsonPretty(hooksPath, { ...doc, hooks: stripCodexHookGroups(doc.hooks) });
}

function installCodex({ configToml, hooksJson, agentsMd }, bridgeBin, ruleText, { backup = false } = {}) {
  upsertMarkedBlock(configToml, buildCodexTomlBlock(bridgeBin), { begin: TOML_BEGIN, end: TOML_END, backup });
  mergeCodexHooks(hooksJson, bridgeBin, { backup });
  upsertMarkedBlock(agentsMd, ruleText, { backup });
}

function uninstallCodex({ configToml, hooksJson, agentsMd }) {
  removeMarkedBlock(configToml, { begin: TOML_BEGIN, end: TOML_END });
  stripCodexHooks(hooksJson);
  removeMarkedBlock(agentsMd);
}

function codexRepoPaths(repoRootNative) {
  return {
    configToml: path.join(repoRootNative, '.codex', 'config.toml'),
    hooksJson: path.join(repoRootNative, '.codex', 'hooks.json'),
    agentsMd: path.join(repoRootNative, 'AGENTS.md'),
  };
}

function codexGlobalPaths(homeDir) {
  const codexHome = process.env.CODEX_HOME || path.join(homeDir, '.codex');
  return {
    configToml: path.join(codexHome, 'config.toml'),
    hooksJson: path.join(codexHome, 'hooks.json'),
    agentsMd: path.join(codexHome, 'AGENTS.md'),
  };
}

/** True unless `[features]` sets `hooks = false` (or the deprecated `codex_hooks = false`). */
function codexHooksEnabled(tomlText) {
  let section = '';
  for (const raw of tomlText.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { section = header[1].trim(); continue; }
    const dotted = /^features\.(hooks|codex_hooks)\s*=\s*false$/.test(line) && section === '';
    const inFeatures = section === 'features' && /^(hooks|codex_hooks)\s*=\s*false$/.test(line);
    if (dotted || inFeatures) return false;
  }
  return true;
}

function codexChecks({ configToml, hooksJson, agentsMd }) {
  const checks = [];
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
  const toml = read(configToml);
  const hasMcp = Boolean(toml && toml.includes(TOML_BEGIN) && toml.includes(`[mcp_servers.${PLUGIN_NAME}]`));
  checks.push({ ok: hasMcp, label: 'codex_mcp', detail: hasMcp ? 'ok' : `missing [mcp_servers.${PLUGIN_NAME}] in ${configToml}` });
  let hooksOk = false;
  try {
    const hooks = JSON.parse(read(hooksJson) || '{}').hooks || {};
    hooksOk = ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'].every((ev) => (hooks[ev] || []).some(isCodexGroup));
  } catch { hooksOk = false; }
  checks.push({ ok: hooksOk, label: 'codex_hooks', detail: hooksOk ? `ok — ${CODEX_TRUST_HINT}` : `missing Nexus hooks in ${hooksJson} — ${CODEX_TRUST_HINT}` });
  const md = read(agentsMd);
  const hasMd = Boolean(md && md.includes(CLAUDE_MD_BEGIN));
  checks.push({ ok: hasMd, label: 'codex_agents_md', detail: hasMd ? 'ok' : `missing bridge block in ${agentsMd}` });
  const enabled = toml === null || codexHooksEnabled(toml);
  checks.push({ ok: enabled, label: 'codex_hooks_enabled', detail: enabled ? `ok — ${CODEX_TRUST_HINT}` : `[features] hooks = false in ${configToml}: remova para ativar; depois ${CODEX_TRUST_HINT}` });
  return checks;
}

/**
 * Install Nexus Bridge into a specific repository (non-destructive merge).
 */
export function installRepo(repoPath, { dryRun = false, bridgeBin = BRIDGE_BIN, skills = null, homeDir = os.homedir() } = {}) {
  const repo = resolveRepoInfo(repoPath || process.cwd());
  const active = resolveRepoSkillFormat({ skills, repoRootNative: repo.repoRootNative, homeDir }); // recusa antes de escrever
  const ruleText = buildRuleText(active.format);
  const skillDirs = repoSkillDirs(repo.repoRootNative);
  if (active.scope === 'repo') assertSkillNamesFree(skillDirs, buildSkills({ format: active.format, bridgeBin }));

  const actions = [
    path.join(repo.repoRootNative, '.agents', 'plugins', PLUGIN_NAME),
    path.join(repo.repoRootNative, '.mcp.json'),
    path.join(repo.repoRootNative, '.claude', 'settings.json'),
    path.join(repo.repoRootNative, 'CLAUDE.md'),
    ...skillDirs,
  ];
  const codex = codexRepoPaths(repo.repoRootNative);
  actions.push(codex.configToml, codex.hooksJson, codex.agentsMd);

  if (dryRun) {
    return { dryRun: true, scope: 'repo', repoRoot: repo.repoRoot, repoKey: repo.repoKey, skills: active, targets: actions };
  }

  writeAntigravityPlugin(actions[0], bridgeBin, ruleText);
  removeNexusSkills(path.join(actions[0], 'skills')); // versões anteriores guardavam a skill no plugin
  replaceSkills(skillDirs, active.scope === 'global' ? [] : buildSkills({ format: active.format, bridgeBin }));
  mergeMcpJson(actions[1], bridgeBin);
  mergeClaudeSettings(actions[2], bridgeBin);
  upsertMarkedBlock(actions[3], ruleText);
  installCodex(codex, bridgeBin, ruleText);
  const excluded = ensureGitExclude(repo.repoRootNative);

  return {
    scope: 'repo',
    repoRoot: repo.repoRoot,
    repoKey: repo.repoKey,
    skills: active,
    targets: actions,
    gitExcluded: excluded,
  };
}

/**
 * Install Nexus Bridge globally into `<home>/.gemini` and `<home>/.claude`.
 * Always creates `.bak` backups before touching existing user config files.
 */
export function installGlobal({ homeDir = os.homedir(), dryRun = false, bridgeBin = BRIDGE_BIN, skills = null } = {}) {
  if (skills) assertSkillFormat(skills);
  const format = skills || detectSkillFormat({ homeDir })?.format || 'padrao';
  const active = { format, scope: 'global' };
  const ruleText = buildRuleText(format);
  const skillDirs = globalSkillDirs(homeDir);
  assertSkillNamesFree(skillDirs, buildSkills({ format, bridgeBin }));

  const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
  const claudeJson = path.join(homeDir, '.claude.json');
  const claudeSettings = path.join(homeDir, '.claude', 'settings.json');
  const claudeMd = path.join(homeDir, '.claude', 'CLAUDE.md');
  const codex = codexGlobalPaths(homeDir);
  const targets = [pluginDir, claudeJson, claudeSettings, claudeMd, ...skillDirs, codex.configToml, codex.hooksJson, codex.agentsMd];

  if (dryRun) {
    return { dryRun: true, scope: 'global', homeDir, skills: active, targets };
  }

  writeAntigravityPlugin(pluginDir, bridgeBin, ruleText);
  replaceSkills(skillDirs, buildSkills({ format, bridgeBin }));
  mergeMcpJson(claudeJson, bridgeBin, { backup: true });
  mergeClaudeSettings(claudeSettings, bridgeBin, { backup: true });
  upsertMarkedBlock(claudeMd, ruleText);
  installCodex(codex, bridgeBin, ruleText, { backup: true });

  return { scope: 'global', homeDir, skills: active, targets };
}

/** Pastas vazias ainda abertas em outro programa não contam como instalação; arquivos, sim. */
function removalResult(leftovers) {
  return { removed: leftovers.every((p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() !== false), leftovers };
}

/**
 * Uninstall Nexus Bridge from a repository or global home directory.
 */
export function uninstallRepo(repoPath) {
  const repo = resolveRepoInfo(repoPath || process.cwd());
  const pluginDir = path.join(repo.repoRootNative, '.agents', 'plugins', PLUGIN_NAME);
  const leftovers = removeTree(pluginDir);
  const mcpJson = path.join(repo.repoRootNative, '.mcp.json');
  if (fs.existsSync(mcpJson)) {
    const doc = readJsonSafe(mcpJson, {});
    if (doc.mcpServers && doc.mcpServers[PLUGIN_NAME]) {
      delete doc.mcpServers[PLUGIN_NAME];
      writeJsonPretty(mcpJson, doc);
    }
  }
  stripClaudeHooks(path.join(repo.repoRootNative, '.claude', 'settings.json'));
  repoSkillDirs(repo.repoRootNative).forEach((dir) => removeNexusSkills(dir, leftovers));
  removeMarkedBlock(path.join(repo.repoRootNative, 'CLAUDE.md'));
  uninstallCodex(codexRepoPaths(repo.repoRootNative));
  return { scope: 'repo', repoRoot: repo.repoRoot, ...removalResult(leftovers) };
}

export function uninstallGlobal({ homeDir = os.homedir() } = {}) {
  const leftovers = removeTree(path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME));
  const claudeJson = path.join(homeDir, '.claude.json');
  if (fs.existsSync(claudeJson)) {
    const doc = readJsonSafe(claudeJson, {});
    if (doc.mcpServers && doc.mcpServers[PLUGIN_NAME]) {
      delete doc.mcpServers[PLUGIN_NAME];
      writeJsonPretty(claudeJson, doc);
    }
  }
  stripClaudeHooks(path.join(homeDir, '.claude', 'settings.json'));
  globalSkillDirs(homeDir).forEach((dir) => removeNexusSkills(dir, leftovers));
  removeMarkedBlock(path.join(homeDir, '.claude', 'CLAUDE.md'));
  uninstallCodex(codexGlobalPaths(homeDir));
  return { scope: 'global', homeDir, ...removalResult(leftovers) };
}

// Itens que só existem quando o Nexus foi instalado ali (um settings.json do usuário não conta).
const PROJECT_MARKERS = ['agy_repo_plugin', 'agy_repo_mcp', 'claude_repo_mcp', 'claude_md_protocol', 'codex_mcp'];
const GLOBAL_MARKERS = ['agy_global_mcp', 'claude_global_mcp', 'codex_mcp'];

/**
 * Validate installation health for a repo (or global home directory).
 */
export function runDoctor({ repoPath = null, homeDir = os.homedir(), checkGlobal = false } = {}) {
  const checks = [];
  const checkJson = (label, filePath, predicate) => {
    if (!fs.existsSync(filePath)) {
      checks.push({ ok: false, label, detail: `missing: ${filePath}` });
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const ok = predicate ? Boolean(predicate(parsed)) : true;
      checks.push({ ok, label, detail: ok ? 'ok' : `invalid config in ${filePath}` });
    } catch (err) {
      checks.push({ ok: false, label, detail: `JSON parse error: ${err.message}` });
    }
  };

  checks.push({
    ok: fs.existsSync(BRIDGE_BIN),
    label: 'bridge_bin',
    detail: fs.existsSync(BRIDGE_BIN) ? BRIDGE_BIN : `missing ${BRIDGE_BIN}`,
  });

  const oldDaemon = outdatedDaemon();
  checks.push({
    ok: !oldDaemon,
    label: 'daemon',
    detail: oldDaemon ? `o daemon em execução (pid ${oldDaemon.pid}) é de uma versão anterior; rode install para trocá-lo` : 'ok',
  });

  if (checkGlobal) {
    const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
    checkJson('agy_global_plugin', path.join(pluginDir, 'plugin.json'), (p) => p.name === PLUGIN_NAME);
    checkJson('agy_global_mcp', path.join(pluginDir, 'mcp_config.json'), (p) => Boolean(p.mcpServers?.[PLUGIN_NAME]));
    checkJson('agy_global_hooks', path.join(pluginDir, 'hooks.json'), (p) => Boolean(p[PLUGIN_NAME]?.PreInvocation));
    checkJson('claude_global_mcp', path.join(homeDir, '.claude.json'), (p) => Boolean(p.mcpServers?.[PLUGIN_NAME]));
    checkJson('claude_global_hooks', path.join(homeDir, '.claude', 'settings.json'), (p) => Boolean(p.hooks?.PostToolUse));
    checks.push(skillsCheck({ homeDir }));
    checks.push(...codexChecks(codexGlobalPaths(homeDir)));
  } else {
    const repo = resolveRepoInfo(repoPath || process.cwd());
    const pluginDir = path.join(repo.repoRootNative, '.agents', 'plugins', PLUGIN_NAME);
    checkJson('agy_repo_plugin', path.join(pluginDir, 'plugin.json'), (p) => p.name === PLUGIN_NAME);
    checkJson('agy_repo_mcp', path.join(pluginDir, 'mcp_config.json'), (p) => Boolean(p.mcpServers?.[PLUGIN_NAME]));
    checkJson('agy_repo_hooks', path.join(pluginDir, 'hooks.json'), (p) => Boolean(p[PLUGIN_NAME]?.PreInvocation && p[PLUGIN_NAME]?.PreToolUse));
    checkJson('claude_repo_mcp', path.join(repo.repoRootNative, '.mcp.json'), (p) => Boolean(p.mcpServers?.[PLUGIN_NAME]));
    checkJson('claude_repo_hooks', path.join(repo.repoRootNative, '.claude', 'settings.json'), (p) => Boolean(p.hooks?.PreToolUse && p.hooks?.PostToolUse && p.hooks?.Stop));
    const claudeMd = path.join(repo.repoRootNative, 'CLAUDE.md');
    const hasMd = fs.existsSync(claudeMd) && fs.readFileSync(claudeMd, 'utf8').includes(CLAUDE_MD_BEGIN);
    checks.push({ ok: hasMd, label: 'claude_md_protocol', detail: hasMd ? 'ok' : `missing bridge block in ${claudeMd}` });
    checks.push(skillsCheck({ repoRootNative: repo.repoRootNative, homeDir }));
    checks.push(...codexChecks(codexRepoPaths(repo.repoRootNative)));

    // Projeto sem nada do Nexus: as sessões dele usam a instalação global, se houver.
    const installedHere = checks.some((c) => c.ok && PROJECT_MARKERS.includes(c.label));
    if (!installedHere) {
      const global = runDoctor({ homeDir, checkGlobal: true });
      if (global.checks.some((c) => c.ok && GLOBAL_MARKERS.includes(c.label))) {
        const scope = { ok: true, label: 'scope', detail: `sem instalação em ${repo.repoRoot}; conferida a instalação global, que vale para ele` };
        return { ok: global.ok, checks: [scope, ...global.checks] };
      }
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}
