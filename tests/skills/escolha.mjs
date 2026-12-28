// Monta o teste de escolha: só nomes e descrições, sem o gabarito.
import fs from 'node:fs';
import { buildSkills } from '../../src/skills.mjs';

const requests = fs.readFileSync(new URL('./escolha.md', import.meta.url), 'utf8')
  .split(/\r?\n/).filter((l) => /^\d+\. /.test(l)).map((l) => l.split(' → ')[0]);
const skills = buildSkills({ format: 'padrao', bridgeBin: 'bridge.mjs' })
  .map((s) => `- ${s.name}: ${JSON.parse(/^description: (.+)$/m.exec(s.files['SKILL.md'])[1])}`);
process.stdout.write(`Você é uma IA de código e tem estas skills:\n\n${skills.join('\n')}\n\nPara cada pedido, diga qual skill você abriria primeiro, ou "nenhuma". Uma linha por pedido, só "número: nome". Não execute os pedidos.\n\n${requests.join('\n')}\n`);
