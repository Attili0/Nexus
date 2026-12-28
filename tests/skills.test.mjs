import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executeBridgeAction } from '../src/daemon.mjs';
import { evaluateHook } from '../src/hooks.mjs';
import { installGlobal, installRepo, runDoctor, uninstallGlobal, uninstallRepo } from '../src/installer.mjs';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp-server.mjs';
import { resolveRepoInfo } from '../src/paths.mjs';
import { writeState } from '../src/presence.mjs';
import { BridgeStore } from '../src/store.mjs';
import { buildSkills, CASE_NAMES, detectSkillFormat, listSkills, NEXUS_SKILL_NAMES, removeNexusSkills, renderCatalog, SKILL_FORMATS, writeSkills } from '../src/skills.mjs';

const BRIDGE_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'bridge.mjs');
const BIN = 'C:/Ferramentas/código/bin/bridge.mjs';
// Início da skill que versões anteriores instalavam, sem a marca de formato.
const OLD_SKILL = '---\nname: bridge-collab\ndescription: Playbooks for collaboration via Nexus Bridge.\n---\n';
const CENTRAL = '# Coordenar\n\nREGRAS-DA-CENTRAL: node "{{BRIDGE_BIN}}" status';

function fakeSource() {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skills-src-'));
  fs.mkdirSync(path.join(src, 'casos'));
  const catalogo = {
    'nexus-coordenar': { finalidade: 'coordenar', descricao: 'Use quando A', descricao_independentes: 'Use quando B', descricao_roteiro: 'Use quando C' },
    'nexus-roteirizar': { finalidade: 'roteirizar', descricao: 'Use quando D' },
  };
  for (const name of CASE_NAMES) {
    catalogo[`nexus-${name}`] = { finalidade: `caso ${name}`, descricao: `Use quando for: ${name} "aspas"` };
    fs.writeFileSync(path.join(src, 'casos', `${name}.md`), `# ${name}\n\n{{CENTRAL}}\n\nCORPO-${name}`);
  }
  fs.writeFileSync(path.join(src, 'catalogo.json'), JSON.stringify(catalogo));
  fs.writeFileSync(path.join(src, 'central.md'), CENTRAL);
  fs.writeFileSync(path.join(src, 'central-roteiro.md'), 'SEÇÃO-ROTEIRO');
  fs.writeFileSync(path.join(src, 'roteirizar.md'), '# Roteirizar');
  return src;
}
const sourceDir = fakeSource();
const build = (format) => buildSkills({ format, bridgeBin: BIN, sourceDir });
const names = (format) => build(format).map((s) => s.name).sort();
const get = (format, name) => build(format).find((s) => s.name === name);
const md = (format, name) => get(format, name).files['SKILL.md'];

test('cada formato gera o conjunto certo', () => {
  assert.deepEqual(names('padrao'), names('independentes'));
  assert.equal(names('padrao').length, 9);
  assert.deepEqual(names('roteiro'), ['nexus-coordenar', 'nexus-roteirizar']);
  assert.equal(Object.keys(get('roteiro', 'nexus-roteirizar').files).length, 9);
  assert.match(get('roteiro', 'nexus-roteirizar').files['casos/depurar.md'], /CORPO-depurar/);
  assert.doesNotMatch(get('roteiro', 'nexus-roteirizar').files['casos/depurar.md'], /OBRIGATÓRIO|REGRAS-DA-CENTRAL/);
  assert.match(md('roteiro', 'nexus-coordenar'), /SEÇÃO-ROTEIRO/);
  assert.doesNotMatch(md('padrao', 'nexus-coordenar'), /SEÇÃO-ROTEIRO/);
  assert.match(md('padrao', 'nexus-depurar'), /OBRIGATÓRIO.*nexus-coordenar/);
  assert.match(md('independentes', 'nexus-depurar'), /REGRAS-DA-CENTRAL/);
  assert.doesNotMatch(md('independentes', 'nexus-depurar'), /OBRIGATÓRIO/);
  assert.match(md('roteiro', 'nexus-coordenar'), /description: "Use quando C"/);
  assert.throws(() => build('x'), /SKILLS_FORMAT_INVALID/);
});

test('nenhum marcador sobra e o cabeçalho é válido', () => {
  for (const f of SKILL_FORMATS) {
    for (const s of build(f)) {
      assert.ok(NEXUS_SKILL_NAMES.includes(s.name));
      for (const t of Object.values(s.files)) assert.doesNotMatch(t, /\{\{|<bridge>|<caminho-do-bridge>/);
      const header = new RegExp(`^---\\nname: ${s.name}\\ndescription: (".*")\\n---\\n`).exec(s.files['SKILL.md']);
      assert.ok(header, `${f}/${s.name}`);
      assert.match(JSON.parse(header[1]), /^Use quando/);
    }
  }
  assert.ok(md('padrao', 'nexus-coordenar').includes(`node "${BIN}" status`));
});

test('catálogo lista só as skills do formato, uma por linha', () => {
  const lines = renderCatalog('padrao', { sourceDir }).split('\n');
  assert.equal(lines.length, 9);
  assert.ok(lines.includes('- `nexus-depurar`: caso depurar'));
  assert.equal(renderCatalog('roteiro', { sourceDir }).split('\n').length, 2);
});

test('remover só apaga skills do Nexus', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skills-'));
  fs.mkdirSync(path.join(dir, 'minha-skill'));
  fs.mkdirSync(path.join(dir, 'nexus-do-usuario'));
  fs.mkdirSync(path.join(dir, 'bridge-collab'));
  fs.writeFileSync(path.join(dir, 'bridge-collab', 'SKILL.md'), OLD_SKILL);
  writeSkills(dir, build('padrao'));
  const removed = removeNexusSkills(dir);
  assert.equal(removed.length, 10);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['minha-skill', 'nexus-do-usuario']);
  assert.deepEqual(removeNexusSkills(path.join(dir, 'nao-existe')), []);
});

test('detecta o formato instalado, com a instalação global na frente', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-home-'));
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-repo-'));
  assert.equal(detectSkillFormat({ repoRoot, homeDir }), null);
  writeSkills(path.join(repoRoot, '.claude', 'skills'), build('roteiro'));
  assert.deepEqual(detectSkillFormat({ repoRoot, homeDir }), { format: 'roteiro', scope: 'repo' });
  writeSkills(path.join(homeDir, '.claude', 'skills'), build('independentes'));
  assert.deepEqual(detectSkillFormat({ repoRoot, homeDir }), { format: 'independentes', scope: 'global' });
});

// --- Instalação -----------------------------------------------------------

function installEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skills-inst-'));
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(homeDir);
  const newRepo = (name) => {
    const repo = path.join(dir, name);
    fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    return repo;
  };
  const repo = newRepo('medlep');
  const ls = (rel, base = repo) => { try { return fs.readdirSync(path.join(base, rel)).sort(); } catch { return []; } };
  return { dir, homeDir, repo, newRepo, ls };
}
const own = (list) => list.filter((n) => NEXUS_SKILL_NAMES.includes(n)).length;

test('instala padrao, troca para roteiro e preserva skills do usuário', () => {
  const { homeDir, repo, ls } = installEnv();
  for (const p of ['.claude/skills/minha', '.agents/skills/minha', '.claude/skills/bridge-collab', '.agents/plugins/agy-claude-bridge/skills/bridge-collab']) {
    fs.mkdirSync(path.join(repo, p), { recursive: true });
    fs.writeFileSync(path.join(repo, p, 'SKILL.md'), p.endsWith('bridge-collab') ? OLD_SKILL : 'x');
  }
  installRepo(repo, { homeDir });
  for (const d of ['.claude/skills', '.agents/skills']) {
    assert.equal(ls(d).length, 10, d);
    assert.ok(ls(d).includes('minha'));
  }
  assert.ok(!ls('.claude/skills').includes('bridge-collab'));
  assert.deepEqual(ls('.agents/plugins/agy-claude-bridge/skills'), [], 'o plugin do projeto não duplica skills');
  installRepo(repo, { homeDir, skills: 'roteiro' });
  assert.equal(ls('.agents/skills').length, 3);
  installRepo(repo, { homeDir });
  assert.equal(detectSkillFormat({ repoRoot: repo, homeDir }).format, 'roteiro');
  assert.throws(() => installRepo(repo, { homeDir, skills: 'xyz' }), /SKILLS_FORMAT_INVALID/);
  uninstallRepo(repo);
  assert.deepEqual(ls('.claude/skills'), ['minha']);
  assert.deepEqual(ls('.agents/skills'), ['minha']);
});

test('global manda no formato', () => {
  const { homeDir, repo, newRepo, ls } = installEnv();
  installRepo(repo, { homeDir });
  installGlobal({ homeDir, skills: 'independentes' });
  assert.equal(own(ls('.claude/skills', homeDir)), 9);
  assert.equal(own(ls('.agents/skills', homeDir)), 9);
  assert.equal(own(ls('.gemini/config/plugins/agy-claude-bridge/skills', homeDir)), 9);
  installRepo(repo, { homeDir });
  assert.equal(own(ls('.claude/skills')), 0, 'a cópia do projeto sairia repetida');
  assert.match(fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), /nexus-depurar/);
  const repo2 = newRepo('outro');
  assert.throws(() => installRepo(repo2, { homeDir, skills: 'roteiro' }), /SKILLS_FORMAT_CONFLICT.*independentes/s);
  assert.deepEqual(fs.readdirSync(repo2), ['.git'], 'recusa antes de escrever');
  installGlobal({ homeDir });
  assert.equal(detectSkillFormat({ homeDir }).format, 'independentes', 'mantém o formato');
  uninstallGlobal({ homeDir });
  assert.equal(own(ls('.claude/skills', homeDir)) + own(ls('.agents/skills', homeDir)), 0);
});

test('doctor aponta skills ausentes e conflito com a global', () => {
  const { homeDir, repo } = installEnv();
  const check = () => runDoctor({ repoPath: repo, homeDir }).checks.find((c) => c.label === 'skills');
  installRepo(repo, { homeDir });
  assert.equal(check().ok, true, check().detail);
  fs.rmSync(path.join(repo, '.agents', 'skills', 'nexus-revisar'), { recursive: true });
  assert.equal(check().ok, false);
  assert.match(check().detail, /nexus-revisar/);
  installRepo(repo, { homeDir });
  installGlobal({ homeDir, skills: 'roteiro' });
  assert.equal(check().ok, false);
  assert.match(check().detail, /padrao.*roteiro|roteiro.*padrao/s);
  assert.equal(runDoctor({ homeDir, checkGlobal: true }).checks.find((c) => c.label === 'skills').ok, true);
});

test('regra do projeto traz o catálogo do formato e não cresce', () => {
  const { homeDir, repo } = installEnv();
  for (const format of SKILL_FORMATS) {
    installRepo(repo, { homeDir, skills: format });
    for (const file of ['CLAUDE.md', 'AGENTS.md', '.agents/plugins/agy-claude-bridge/rules/AGENTS.md']) {
      const block = fs.readFileSync(path.join(repo, file), 'utf8');
      assert.ok(block.split(/\s+/).length <= 440, `${format} ${file}: ${block.split(/\s+/).length}`);
      assert.doesNotMatch(block, /\{\{/);
      for (const { name } of listSkills(format)) assert.ok(block.includes(name), name);
    }
  }
});

test('bridge_status mostra presença e valores atuais, e o aviso inicial também', async () => {
  const { dir, homeDir, repo } = installEnv();
  installRepo(repo, { homeDir });
  const dbPath = path.join(dir, 'bridge.db');
  const store = new BridgeStore(dbPath);
  const root = resolveRepoInfo(repo).repoRoot;
  store.registerSession({ sessionId: 'cc-aaaaaa', engine: 'claude', repoPath: repo });
  store.registerSession({ sessionId: 'agy-cccccc', engine: 'antigravity', repoPath: repo });
  store.registerSession({ sessionId: 'cdx-bbbbbb', engine: 'codex', repoPath: repo });
  writeState(root, 'agy-cccccc', { state: 'listening', token: 't' });
  store.setUserSettings({ autonomy: 'livre' });
  const client = { call: async (a, p) => executeBridgeAction(store, a, p), wait: async () => ({}) };
  const h = createMcpHandler({ client, engine: 'claude', defaultSessionId: 'cc-aaaaaa', defaultRepoPath: repo, homeDir });
  const out = (await h.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_status', arguments: {} } })).result.content[0].text;
  assert.match(out, /COORDENAÇÃO: autonomia=livre roteirista=perguntar formato=padrao/);
  assert.match(out, /agy-cccccc\(antigravity\) \(escutando\)/);
  assert.match(out, /cdx-bbbbbb\(codex\) \(fora\)/);
  const start = evaluateHook({ engine: 'claude', event: 'SessionStart', dbPath, payload: { session_id: 'dddddddd', cwd: repo } });
  assert.match(start.hookSpecificOutput.additionalContext, /autonomia=livre roteirista=perguntar formato=/);
  assert.match(start.hookSpecificOutput.additionalContext, /agy-cccccc\(antigravity\) \(escutando\)/);
});

test('CLI: skills lista finalidades e install aceita --skills', () => {
  const { dir, homeDir, repo } = installEnv();
  const run = (...args) => spawnSync(process.execPath, [BRIDGE_BIN, ...args], { encoding: 'utf8', env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: path.join(homeDir, '.codex'), AGY_CLAUDE_BRIDGE_HOME: path.join(dir, 'data') } });
  assert.match(run('skills', '--repo', repo).stdout, /nenhum formato instalado/);
  const bad = run('install', '--repo', repo, '--skills', 'xyz');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /SKILLS_FORMAT_INVALID/);
  assert.equal(run('install', '--repo', repo, '--skills', 'roteiro').status, 0);
  assert.match(run('skills', '--repo', repo).stdout, /roteiro[\s\S]*nexus-roteirizar/);
  assert.equal(JSON.parse(run('skills', '--repo', repo, '--json').stdout).format, 'roteiro');
});

// --- Fonte real -----------------------------------------------------------

const words = (s) => s.split(/\s+/).filter(Boolean).length;
const SOURCE = path.resolve(path.dirname(BRIDGE_BIN), '..', 'templates', 'skills');
const readReal = (...p) => fs.readFileSync(path.join(SOURCE, ...p), 'utf8');

test('fonte real: tamanhos, descrições e operações que existem', () => {
  assert.ok(words(readReal('central.md')) <= 900, `central: ${words(readReal('central.md'))}`);
  assert.ok(words(readReal('central-roteiro.md')) <= 200);
  assert.ok(words(readReal('roteirizar.md')) <= 500);
  const catalog = JSON.parse(readReal('catalogo.json'));
  for (const [name, entry] of Object.entries(catalog)) {
    for (const [key, text] of Object.entries(entry).filter(([k]) => k.startsWith('descricao'))) {
      assert.ok(text.length <= 300 && text.startsWith('Use quando'), `${name}.${key}: ${text.length}`);
    }
  }
  const ops = Object.fromEntries(MCP_TOOLS.map((t) => [t.name, t.inputSchema.properties.op?.enum]));
  for (const file of ['central.md', 'central-roteiro.md', 'roteirizar.md', ...CASE_NAMES.map((n) => `casos/${n}.md`)]) {
    const text = readReal(file);
    for (const [, tool] of text.matchAll(/(bridge_\w+)/g)) assert.ok(tool in ops, `${file}: ${tool}`);
    for (const [, tool, op] of text.matchAll(/(bridge_\w+)\(\{\s*op: "(\w+)"/g)) assert.ok(ops[tool]?.includes(op), `${file}: ${tool} ${op}`);
  }
});

test('fonte real: cada caso tem as seções na ordem e chama a central uma vez', () => {
  const sections = ['Quando usar', 'Papéis', 'O que cada um entrega', 'Prioridades', 'Quando não colaborar', 'Erros comuns'];
  for (const name of CASE_NAMES) {
    const text = readReal('casos', `${name}.md`);
    assert.ok(words(text) <= 500, `${name}: ${words(text)}`);
    assert.equal(text.split('{{CENTRAL}}').length, 2, name);
    assert.deepEqual([...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]), sections, name);
  }
});

test('skill do usuário com nome igual ao do Nexus: não é substituída nem removida', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skill-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skill-repo-'));
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const mine = path.join(repo, '.claude', 'skills', 'nexus-revisar', 'SKILL.md');
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  fs.writeFileSync(mine, '---\nname: nexus-revisar\n---\nminha');
  assert.throws(() => installRepo(repo, { homeDir: home }), /SKILL_NAME_TAKEN.*nexus-revisar/);
  assert.equal(fs.existsSync(path.join(repo, '.mcp.json')), false, 'nada é escrito');
  uninstallRepo(repo);
  assert.match(fs.readFileSync(mine, 'utf8'), /minha/);
});

// Como o Antigravity: um programa com a pasta aberta. No Windows, isso impede apagá-la.
async function holdDir(dir) {
  const child = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)'], { cwd: dir });
  await new Promise((r) => child.stdout.once('data', r));
  return () => new Promise((r) => { child.once('exit', r); child.kill(); });
}

test('uninstall com a pasta do plugin em uso: remove o resto e informa a pasta vazia', { skip: process.platform !== 'win32' }, async () => {
  const { homeDir, repo, ls } = installEnv();
  installRepo(repo, { homeDir });
  const plugin = path.join(repo, '.agents', 'plugins', 'agy-claude-bridge');
  const release = await holdDir(plugin);
  try {
    const res = uninstallRepo(repo);
    assert.equal(res.removed, true);
    assert.deepEqual(res.leftovers, [plugin]);
    assert.deepEqual(fs.readdirSync(plugin), []);
    assert.deepEqual(ls('.claude/skills'), []);
    assert.deepEqual(ls('.agents/skills'), []);
    assert.doesNotMatch(fs.readFileSync(path.join(repo, '.mcp.json'), 'utf8'), /agy-claude-bridge/);
    assert.doesNotMatch(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'), /bridge\.mjs/);
  } finally {
    await release();
  }
  assert.deepEqual(uninstallRepo(repo).leftovers, []);
  assert.equal(fs.existsSync(plugin), false);
});

test('trocar de formato com uma pasta de skill em uso não interrompe o install', { skip: process.platform !== 'win32' }, async () => {
  const { homeDir, repo } = installEnv();
  installRepo(repo, { homeDir });
  const release = await holdDir(path.join(repo, '.agents', 'skills', 'nexus-revisar'));
  try {
    installRepo(repo, { homeDir, skills: 'roteiro' });
    assert.equal(runDoctor({ repoPath: repo, homeDir }).checks.find((c) => c.label === 'skills').ok, true);
    assert.equal(fs.existsSync(path.join(repo, '.agents', 'skills', 'nexus-revisar', 'SKILL.md')), false);
  } finally {
    await release();
  }
});

test('uninstall com arquivo que não pode ser apagado: segue e não diz que removeu', { skip: process.platform !== 'win32' }, () => {
  const { homeDir, repo, ls } = installEnv();
  installRepo(repo, { homeDir });
  const file = path.join(repo, '.agents', 'plugins', 'agy-claude-bridge', 'plugin.json');
  const real = fs.unlinkSync;
  const realRm = fs.rmSync;
  const denied = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  fs.unlinkSync = (p) => (path.resolve(p) === file ? denied() : real(p));
  fs.rmSync = (p, o) => (file.startsWith(path.resolve(p)) ? denied() : realRm(p, o));
  try {
    const res = uninstallRepo(repo);
    assert.equal(res.removed, false);
    assert.ok(res.leftovers.includes(file));
    assert.deepEqual(ls('.claude/skills'), []);
  } finally {
    fs.unlinkSync = real;
    fs.rmSync = realRm;
  }
});
