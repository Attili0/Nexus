import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, removeTree, toCommandPath } from './paths.mjs';

export const DEFAULT_SOURCE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'skills');
export const SKILL_FORMATS = Object.freeze(['padrao', 'independentes', 'roteiro']);
export const CASE_NAMES = Object.freeze(['desenvolver', 'depurar', 'refatorar', 'revisar', 'pesquisar', 'seguranca', 'experimentos', 'conteudo']);

const CASE_SKILLS = CASE_NAMES.map((n) => `nexus-${n}`);
const SKILLS_BY_FORMAT = {
  padrao: ['nexus-coordenar', ...CASE_SKILLS],
  independentes: ['nexus-coordenar', ...CASE_SKILLS],
  roteiro: ['nexus-coordenar', 'nexus-roteirizar'],
};

/** Tudo o que o Nexus já instalou como skill, inclusive a `bridge-collab` de versões anteriores. */
export const NEXUS_SKILL_NAMES = Object.freeze(['nexus-coordenar', ...CASE_SKILLS, 'nexus-roteirizar', 'bridge-collab']);

const CENTRAL_POINTER = '**OBRIGATÓRIO:** leia a skill `nexus-coordenar` antes de chamar outra IA.';
const FORMAT_MARK = /<!-- nexus-format: (\w+) -->/;

export function assertSkillFormat(format) {
  if (!SKILL_FORMATS.includes(format)) {
    const err = new Error(`SKILLS_FORMAT_INVALID: "${format}". Use ${SKILL_FORMATS.join(', ')}.`);
    err.code = 'SKILLS_FORMAT_INVALID';
    throw err;
  }
}

function readSource(sourceDir, ...parts) {
  return fs.readFileSync(path.join(sourceDir, ...parts), 'utf8').replace(/\r\n/g, '\n').trim();
}

function readCatalog(sourceDir) {
  return JSON.parse(readSource(sourceDir, 'catalogo.json'));
}

/** Monta as skills de um formato a partir da fonte única em `templates/skills/`. */
export function buildSkills({ format, bridgeBin, sourceDir = DEFAULT_SOURCE_DIR }) {
  assertSkillFormat(format);
  const catalog = readCatalog(sourceDir);
  const bin = toCommandPath(bridgeBin);
  const central = readSource(sourceDir, 'central.md');
  const fill = (text, centralText = '') => text
    .replaceAll('{{CENTRAL}}', () => centralText)
    .replaceAll('{{BRIDGE_BIN}}', () => bin)
    .replace(/\n{3,}/g, '\n\n');
  const skill = (name, body, extraFiles = {}) => {
    const entry = catalog[name];
    const description = entry[`descricao_${format}`] || entry.descricao;
    return {
      name,
      files: {
        'SKILL.md': `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n<!-- nexus-format: ${format} -->\n\n${body}\n`,
        ...extraFiles,
      },
    };
  };

  if (format === 'roteiro') {
    const cases = Object.fromEntries(CASE_NAMES.map((n) => [`casos/${n}.md`, `${fill(readSource(sourceDir, 'casos', `${n}.md`))}\n`]));
    return [
      skill('nexus-coordenar', fill(`${central}\n\n${readSource(sourceDir, 'central-roteiro.md')}`)),
      skill('nexus-roteirizar', fill(readSource(sourceDir, 'roteirizar.md')), cases),
    ];
  }
  // Embutida em um caso, a central desce um nível de título para não competir com o dele.
  const embedded = format === 'independentes' ? central.replace(/^#/gm, '##') : CENTRAL_POINTER;
  return [
    skill('nexus-coordenar', fill(central)),
    ...CASE_NAMES.map((n) => skill(`nexus-${n}`, fill(readSource(sourceDir, 'casos', `${n}.md`), embedded))),
  ];
}

/** Nome e finalidade de cada skill do formato. */
export function listSkills(format, { sourceDir = DEFAULT_SOURCE_DIR } = {}) {
  assertSkillFormat(format);
  const catalog = readCatalog(sourceDir);
  return SKILLS_BY_FORMAT[format].map((name) => ({ name, purpose: catalog[name].finalidade }));
}

/** Uma linha por skill, para as instruções do projeto. */
export function renderCatalog(format, options = {}) {
  return listSkills(format, options).map((s) => `- \`${s.name}\`: ${s.purpose}`).join('\n');
}

export function writeSkills(skillsDir, skills) {
  for (const { name, files } of skills) {
    for (const [rel, text] of Object.entries(files)) {
      const file = path.join(skillsDir, name, rel);
      ensureDir(path.dirname(file));
      fs.writeFileSync(file, text, 'utf8');
    }
  }
}

/** Foi o Nexus que escreveu esta skill? O nome não basta: o usuário pode ter uma igual. */
function isOurs(skillsDir, name) {
  try {
    const text = fs.readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
    return FORMAT_MARK.test(text) || (name === 'bridge-collab' && text.includes('Nexus Bridge'));
  } catch {
    return false;
  }
}

/** Skills do usuário que têm o nome de uma das que seriam escritas em `skillsDir`. */
export function takenSkillPaths(skillsDir, names) {
  return names
    .filter((name) => fs.existsSync(path.join(skillsDir, name, 'SKILL.md')) && !isOurs(skillsDir, name))
    .map((name) => path.join(skillsDir, name));
}

/** Remove só as skills que o Nexus instalou; as do usuário ficam. Devolve as removidas e soma em `leftovers` o que sobrou. */
export function removeNexusSkills(skillsDir, leftovers = []) {
  const removed = NEXUS_SKILL_NAMES.filter((name) => isOurs(skillsDir, name));
  for (const name of removed) leftovers.push(...removeTree(path.join(skillsDir, name)));
  return removed;
}

function formatIn(baseDir) {
  try {
    const text = fs.readFileSync(path.join(baseDir, '.claude', 'skills', 'nexus-coordenar', 'SKILL.md'), 'utf8');
    return FORMAT_MARK.exec(text)?.[1] || null;
  } catch {
    return null;
  }
}

/** Formato em vigor. As ferramentas dão preferência à skill global, então ela vem primeiro. */
export function detectSkillFormat({ repoRoot = null, homeDir = null }) {
  const global = homeDir && formatIn(homeDir);
  if (global) return { format: global, scope: 'global' };
  const repo = repoRoot && formatIn(repoRoot);
  return repo ? { format: repo, scope: 'repo' } : null;
}
