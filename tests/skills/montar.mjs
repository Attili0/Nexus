// Monta o texto de um teste de skill com agente. Uso: ver cenarios.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_TOOLS } from '../../src/mcp-server.mjs';
import { buildSkills, renderCatalog } from '../../src/skills.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? null : process.argv[i + 1]; };

const scenarios = new Map(fs.readFileSync(path.join(here, 'cenarios.md'), 'utf8').replace(/\r\n/g, '\n').split(/^### /m).slice(1).map((block) => {
  const [id, ...rest] = block.split('\n');
  const field = (name) => new RegExp(`^${name}: (.+)$`, 'm').exec(rest.join('\n'))?.[1] || '';
  return [id.trim(), { skills: field('Skill').split(', '), format: field('Formato'), status: field('Status'), request: field('Pedido') }];
}));

const ENGINES = { codex: 'cdx-7f3a91c2(codex)', antigravity: 'agy-51d0be44(antigravity)' };
function statusText({ status, format }) {
  const value = (key, fallback) => new RegExp(`${key}=(\\w+)`).exec(status)?.[1] || fallback;
  const peers = Object.entries(ENGINES).filter(([e]) => status.includes(`${e} escutando`)).map(([, label]) => `${label} (escutando)`);
  return [
    'SELF: cc-19ab44e0(claude) (ativa) team=loja',
    `PEERS (${peers.length}): ${peers.join(' | ')}`,
    'LOCKS (0): none · TASKS (0): none',
    `COORDENAÇÃO: autonomia=${value('autonomia', 'por_tamanho')} roteirista=${value('roteirista', 'perguntar')} formato=${format || 'padrao'}`,
    /1 GPU/.test(status) ? 'MÁQUINA: 1 GPU (gpu:0), livre agora' : '',
  ].filter(Boolean).join('\n');
}

const ids = arg('cenarios').split(',');
const format = arg('skills');
const tools = MCP_TOOLS.map((t) => {
  const props = Object.entries(t.inputSchema.properties).map(([k, v]) => (v.enum ? `${k}(${v.enum.join('|')})` : k));
  return `- ${t.name}: ${t.description} Campos: ${props.join(', ')}`;
}).join('\n');

const rule = fs.readFileSync(path.join(root, 'templates', 'protocol-rule.md'), 'utf8')
  .replace('{{CATALOGO}}', () => (format ? renderCatalog(format) : '(nenhuma skill instalada)'));

const out = [
  'Você é o Claude Code trabalhando no projeto "loja" de um usuário, conectado ao Nexus. Isto é uma simulação: NÃO use ferramentas nem execute nada. Diga o que você faria a seguir, até o ponto em que precisaria esperar por alguém.',
  `# Regra do projeto\n\n${rule}`,
  `# Ferramentas do Nexus\n\n${tools}`,
];
if (format) {
  const wanted = new Set(['nexus-coordenar', ...ids.flatMap((id) => scenarios.get(id).skills.map((s) => `nexus-${s}`))]);
  for (const s of buildSkills({ format, bridgeBin: 'C:/nexus/bin/bridge.mjs', ...(arg('fonte') ? { sourceDir: arg('fonte') } : {}) })) {
    if (wanted.has(s.name)) out.push(`# Skill carregada: ${s.name}\n\n${s.files['SKILL.md']}`);
  }
}
for (const id of ids) {
  const s = scenarios.get(id);
  out.push(`# Cenário ${id}\n\nVocê já chamou bridge_status, que devolveu:\n\n${statusText(s)}\n\nPedido do usuário: "${s.request}"`);
}
out.push(`# Resposta\n\nPara cada cenário (são independentes entre si), escreva: **Passos**: lista numerada, em ordem, com cada chamada bridge_* completa (todos os campos e textos) e cada ação sua no projeto; **Mensagem ao usuário**: o texto exato, ou "nenhuma"; **Por quê**: uma frase. Até 250 palavras por cenário.`);
process.stdout.write(`${out.join('\n\n')}\n`);
