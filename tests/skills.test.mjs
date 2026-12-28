import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSkills, CASE_NAMES, detectSkillFormat, NEXUS_SKILL_NAMES, removeNexusSkills, renderCatalog, SKILL_FORMATS, writeSkills } from '../src/skills.mjs';

const BIN = 'C:/Ferramentas/código/bin/bridge.mjs';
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
