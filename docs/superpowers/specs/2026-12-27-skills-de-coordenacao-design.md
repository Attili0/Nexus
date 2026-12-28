# Design — Skills de coordenação entre agentes

Data: 2026-12-27 · Status: aprovado para planejamento

Marcação: **[usuário]** = decidido pelo usuário; **[proposta]** = escolha de quem desenhou, aberta a correção.

## 1. Intenção e porquê

O Nexus já conecta as IAs entre si, com o hardware e com o usuário, mas as IAs não sabem
quando nem como usá-lo. Hoje existe uma única skill (`bridge-collab`), cuja descrição conta
o que ela contém e não quando usá-la, e o Codex nem a recebe.

Objetivo: que as IAs escolham sozinhas a melhor forma de trabalhar juntas em cada tarefa,
**sem pedido explícito**, para o usuário deixar de ser o coordenador manual. É um passo do
Nexus em direção a um *harness*.

## 2. Objetivos, não-objetivos, anti-objetivos

**Objetivos**
- Skills por tipo de trabalho, aplicáveis com cinco prioridades (economia, robustez, revisão,
  velocidade, equilíbrio). [usuário]
- Descoberta sem pedido explícito nas três ferramentas. [usuário]
- Autonomia configurável: "por tamanho" (padrão), "livre", "sempre perguntar". [usuário]
- Três formatos: "central e por caso" (padrão), "independentes" e "roteiro". [usuário]
- Uma sessão chama a outra por mensagem e ela acorda sozinha; o usuário nunca precisa cutucar
  uma janela. [usuário]
- Cada skill testada com agentes, sem e com ela, antes de ser entregue (`writing-skills`). [usuário]

**Não-objetivos**
- Abrir sessões de IA. O Nexus acorda sessões paradas (seção 8.1), mas não abre as fechadas.
- Executar agentes em modelos locais: etapa seguinte (seção 12).
- Bloquear tecnicamente uma IA que desobedeça ao nível de autonomia; o nível é orientação.
- Medir o gasto real de tokens de cada ferramenta (o Nexus só enxerga as próprias mensagens).
- Ferramenta MCP nova para entregar roteiros: as atuais bastam.

**Anti-objetivos** (falhas mesmo se "funcionar")
- Colaborar por colaborar: chamar outra IA quando uma sozinha faria melhor ou mais barato.
- Gastar a cota de outra IA em trabalho grande sem o "ok", fora do nível "livre".
- Pedir ao usuário que leve recado de uma sessão a outra.
- IAs se acordando em círculo e gastando cota sem o usuário perceber.
- Duas IAs fazendo o mesmo trabalho, ou nenhuma, por falha na passagem de bastão.
- Encher o contexto de toda sessão com texto de skill que não será usado.
- Usar `nexus-seguranca` contra alvo sem autorização.

## 3. Restrições

- Node ≥ 22.5, zero dependências, sem build. Windows principal; Linux continua funcionando.
- O Nexus não abre processos para notificar. A escuta (seção 8.1) é um hook aberto pela própria
  ferramenta de IA. Os demais hooks continuam rápidos, e todos falham abertos.
- O Codex limita a lista inicial de skills a 2% do contexto (ou 8.000 caracteres). Cada
  descrição terá no máximo 300 caracteres, com os gatilhos no começo.
- `SKILL.md` curto: até 500 palavras nas skills de caso e 900 na central. [proposta]
- Textos em português; as descrições incluem termos usuais em inglês (*debug*, *review*). [proposta]
- O documento antigo de agendamento de GPUs não é mencionado em lugar nenhum.

## 4. Abordagens consideradas

| Abordagem | A favor | Contra | Decisão |
|---|---|---|---|
| Central + skills curtas por caso | Regras em um lugar; caso novo é um arquivo pequeno | A IA lê dois arquivos ao colaborar | **Padrão** [usuário] |
| Skills independentes | A IA lê um arquivo só | Regras repetidas no contexto | Opção [usuário] |
| Roteiro | Um plano único, sob medida para a tarefa, escrito por uma IA escolhida | Um passo a mais antes de começar | Opção [usuário] |
| Uma skill por par caso × prioridade | — | Dezenas de skills quase iguais; escolha errada | Descartada |

As três saem de **uma só fonte**. O instalador monta o formato escolhido, então nenhuma regra
é mantida em duplicidade à mão.

## 5. As skills

### 5.1 `nexus-coordenar` (central)

Substitui `bridge-collab`. Contém, nesta ordem:

**a) Vale chamar outra IA?** A IA começa por `bridge_status`, que mostra quem está aberto, o
nível de autonomia e o formato. Chama outra IA só se houver uma sessão ao alcance (ver abaixo)
**e** pelo menos um destes sinais:
- duas ou mais partes sem dependência entre si e sem arquivos em comum;
- um erro custaria mais que uma revisão (segurança, dados, algo irreversível ou público);
- há várias hipóteses ou fontes plausíveis para investigar ao mesmo tempo;
- o material é grande demais para uma sessão ler bem;
- a outra tem uma capacidade que falta a esta.

Trabalha sozinha se a tarefa for sequencial, se explicar custar mais que fazer, se todos
precisarem dos mesmos arquivos ou se ninguém estiver ao alcance.

*Ao alcance:* sessão aberta que está trabalhando ou escutando. `bridge_status` mostra o estado:

| Estado | Significa | O que a IA faz |
|---|---|---|
| ativa | Está trabalhando | Pode chamar; ela lê a mensagem durante o trabalho |
| escutando | Parada, com a escuta ligada | Pode chamar; a mensagem a acorda |
| fora | Fechada, ou com a escuta desligada | Não chama. Segue sozinha ou procura outra |

**b) Autonomia.** *Pequeno* = perguntas, consultas ou revisões a **uma** IA, que não edita nada,
em até **duas** trocas de ida e volta na tarefa toda. *Grande* = todo o resto: delegar produção
ou edição, envolver mais de uma IA ou passar de duas trocas. [proposta]

| Nível | Pequeno | Grande |
|---|---|---|
| Por tamanho (padrão) | Faz e avisa | Pede um "ok" com o plano: quem faz o quê e por quê |
| Livre | Faz e avisa | Faz e avisa |
| Sempre perguntar | Pede "ok" | Pede "ok" |

- O "ok" é pedido no chat onde o usuário está falando; se ele não estiver ali, por
  `bridge_user({ op: "ask" })`.
- Ele vale para o plano mostrado. Ampliar o plano pede outro "ok".
- Se o usuário já mandou chamar outra IA ("peça ao Codex para revisar"), isso é o "ok".
- Sem resposta, a IA segue sozinha no que não depende dela.
- O nível vale para quem inicia. Quem recebe executa a própria parte e não redelega.

**c) Prioridade.** Deduzida do pedido; na dúvida, equilíbrio. O que o usuário disser prevalece.

| Prioridade | Como trabalham | Quando parar |
|---|---|---|
| Economia | Uma só; no máximo uma consulta pontual, por ponteiros | Primeira resposta útil |
| Robustez | Uma planeja, outra tenta derrubar o plano **antes** de executar, e revisa o resultado | Sem objeção grave, ou 2 rodadas |
| Revisão | Uma produz, outra revisa contra critérios escritos | Aprovado, ou 2 rodadas |
| Velocidade | Contrato combinado primeiro; partes independentes ao mesmo tempo; uma integra | Partes integradas e testadas |
| Equilíbrio | Uma responsável; paraleliza só o que é claramente separado; uma revisão no fim se houver risco | Revisão única resolvida |

Divergência que sobrar após o limite de rodadas vai para o usuário, com as duas posições.

**d) Passagem de bastão.** Toda tarefa delegada (`bridge_task`) leva destinatário explícito
(`assign_to`), objetivo, limites (o que não tocar), critério de pronto, `refs` e a menção ao
"ok" do usuário, quando houve. Quem edita em paralelo pega `bridge_lock` antes. Se ninguém
assumir em 5 minutos, a responsável cancela a tarefa e a faz sozinha. A responsável é sempre a
IA que recebeu o pedido do usuário.

**e) Espera e encerramento.** Quem espera uma resposta faz outra parte do trabalho ou encerra a
vez: a resposta a acorda. Não fica consultando a caixa de entrada. GPU e RAM
sempre reservadas, inclusive em testes curtos. No fim, uma só IA responde ao usuário, libera
locks e reservas e diz em uma linha quem fez o quê.

### 5.2 Skills de caso

Cada uma traz: gatilhos, divisão de papéis, o que cada papel entrega, como as cinco
prioridades mudam a divisão, erros comuns e quando **não** colaborar.

| Skill | Divisão central | Regra própria |
|---|---|---|
| `nexus-desenvolver` | Contrato de interface em `bridge_context`; partes separadas por pasta | Ninguém começa antes do contrato; uma só integra |
| `nexus-depurar` | Cada IA investiga uma hipótese diferente | Só leitura até a causa ser reproduzida; uma só corrige |
| `nexus-refatorar` | Uma altera; outra confere o comportamento | Testes que registram o comportamento vêm antes |
| `nexus-revisar` | Uma produz; outra tenta derrubar | Todo achado traz evidência e cenário de falha; a revisora não corrige |
| `nexus-pesquisar` | Fontes ou perguntas diferentes; checagem cruzada | Toda afirmação tem fonte aberta; o que não foi verificado é marcado |
| `nexus-seguranca` | Uma procura; outra confirma de forma independente | Só código do usuário ou alvo com autorização e escopo declarados; sem isso, não testa |
| `nexus-experimentos` | Configurações ou análises divididas conforme GPU e RAM | Mesma semente, dados e métrica; reserva antes de rodar |
| `nexus-conteudo` | Preparação técnica pelas IAs; julgamento pelo usuário | Reserva de tempo com pontos exatos a observar; nunca presume confirmação |

### 5.3 `nexus-roteirizar` (só no formato roteiro)

Sugestão do usuário: ele escolhe a IA que escreve o roteiro, e a skill para isso vem pronta.

1. A IA que recebe o pedido decide, pela central, se vale colaborar. Se não valer, trabalha sozinha.
2. Se valer e ela não for a roteirista, passa o pedido à roteirista. Sem roteirista definida,
   pergunta ao usuário. Se a escolhida não tiver sessão aberta, avisa e pergunta quem a substitui.
3. A roteirista escreve `.agent-bridge/roteiros/<data>-<assunto>.md` (fora do Git): objetivo,
   prioridade, partes (responsável, entrega, limites, critério de pronto), dependências e
   pontos de conferência. As orientações dos oito casos acompanham a skill como material de
   consulta. Ela devolve o roteiro a quem pediu e não delega nada: seu papel termina aí, a menos
   que o próprio roteiro lhe dê uma parte.
4. Quem recebeu o pedido do usuário mostra o roteiro a ele e pede o "ok", conforme o nível de
   autonomia. Pedir o roteiro à roteirista conta como *pequeno*.
5. Aprovado, essa mesma IA cria uma tarefa por parte, cada uma apontando só para o seu trecho,
   acompanha, integra e responde ao usuário. [proposta]

## 6. Como as IAs encontram as skills

- **Lista nativa:** cada ferramenta mostra nome e descrição à IA. A descrição diz só *quando*
  usar ("Use quando…"), nunca resume o conteúdo.
- **Catálogo nas instruções do projeto:** o bloco do Nexus em `CLAUDE.md`, `AGENTS.md` e na regra
  do Antigravity ganha uma lista de uma linha por skill e a ordem de consultá-la antes de tarefas
  não triviais. O bloco atual é enxugado para o total não crescer. [proposta]
- **Consulta humana:** `node bin/bridge.mjs skills` lista skills, finalidade e formato em uso; o
  README traz a mesma tabela.

| Destino | Projeto | Global |
|---|---|---|
| Claude Code | `.claude/skills/` | `~/.claude/skills/` |
| Codex | `.agents/skills/` | `~/.agents/skills/` |
| Antigravity | `.agents/skills/` (a mesma pasta do Codex) | pasta `skills/` do plugin do Nexus |

## 7. Opções do usuário

- **Autonomia** e **roteirista** (`perguntar`, Claude Code, Antigravity ou Codex): no painel, em
  Notificações → Configurações. Valem para toda a máquina. Padrões: "por tamanho" e "perguntar".
- **Formato:** por projeto (ou global), na instalação: `install --repo "<caminho>" --skills
  padrao|independentes|roteiro`. Sem a opção, mantém o formato já instalado; na primeira vez,
  `padrao`. Trocar de formato remove as skills do anterior. [proposta]
- `bridge_status` mostra os valores **atuais** de autonomia, roteirista e formato; o aviso inicial
  da sessão também os traz. Assim, uma mudança no painel vale já na próxima colaboração.
- **Global e projeto juntos:** as ferramentas não deixam o projeto prevalecer (o Claude Code dá
  preferência à skill global de mesmo nome; o Codex mostra as duas). Por isso, havendo instalação
  global, vale o formato dela: `install --repo` com o mesmo formato não copia as skills, e com
  formato diferente é recusado, explicando como trocar. `doctor` aponta o conflito quando a global
  foi instalada depois. [proposta]

Formatos gerados:

| Formato | O que é instalado |
|---|---|
| `padrao` | Central + 8 de caso, que exigem a leitura da central antes de colaborar |
| `independentes` | 8 de caso com as regras da central embutidas + `nexus-coordenar` para o que não se encaixa em nenhum caso |
| `roteiro` | `nexus-coordenar`, com gatilhos que cobrem todos os casos, + `nexus-roteirizar` |

## 8. Ajustes necessários no Nexus

### 8.1 Escuta: a mensagem acorda a sessão parada

Hoje a mensagem chega ao Nexus, mas uma sessão parada só a lê quando o usuário escreve nela.
Passa a haver uma **escuta**: ao terminar a vez, a sessão deixa ligado um processo leve, que
espera sem gastar tokens. Quando chega uma mensagem, ele a entrega e a sessão volta a trabalhar.

| Ferramenta | Mecanismo | Situação |
|---|---|---|
| Claude Code | Hook `Stop` com `asyncRewake`, que acorda a sessão parada | Documentado; a janela fica livre para o usuário |
| Codex | Hook `Stop` que segura o fim da vez até chegar mensagem e então continua | Continuar a vez é documentado. Hook em segundo plano não acorda o Codex, então a janela pode parecer ocupada durante a espera; falta testar |
| Antigravity | O mesmo do Codex, com `decision: "continue"` | Idem |

- A **primeira tarefa** da construção é provar isso em cada ferramenta: no Claude Code e no
  Antigravity com o usuário, nesta máquina; no Codex, quando estiver instalado. Se segurar a vez
  atrapalhar o usuário a escrever, o mecanismo daquela ferramenta é revisto com ele antes de seguir.
- A escuta também liga quando a sessão abre, onde a ferramenta permitir. Uma escuta por sessão;
  ela termina com a sessão. Se o usuário interromper a IA, a escuta não religa até ele escrever.
- Vem ligada, e pode ser desligada por ferramenta no painel. [proposta]

**Freio contra conversa em círculo** [proposta]
- Só acordam a sessão as mensagens que pedem ação (tarefa, revisão, pergunta, resposta, bloqueio,
  decisão do usuário, aviso de recurso). Avisos de situação e confirmações esperam a próxima vez.
- Depois de **10** despertares seguidos sem o usuário escrever naquela sessão, ela para de acordar,
  as mensagens ficam guardadas e a central de notificações avisa. O número é ajustável no painel.

### 8.2 Demais ajustes

- **Assumir tarefa:** hoje uma segunda IA pode assumir uma tarefa que já tem dona, sem erro. Passa
  a ser recusado, dizendo quem a tem. `assign_to` **reserva** a tarefa: apelidos viram o id da
  sessão na criação, destinatário inexistente é erro, e só ele pode assumi-la. Sem `assign_to`,
  a primeira que assumir fica com ela. Repetir a chamada sendo a dona não é erro.
- **Estado das sessões:** `bridge_status` mostra ativa, escutando ou fora, e a última atividade.
- **Cancelar tarefa:** não existe. `bridge_task` ganha `op: "cancel"`, para quem a criou; avisa
  quem a tiver assumido, e uma tarefa cancelada não pode mais ser assumida nem entregue.
- **Delegação que não chega:** se o aviso ao destinatário falhar, a resposta de `bridge_task` diz
  isso claramente, em vez de omitir.
- **Instalar, remover, diagnosticar:** `install` remove a `bridge-collab` antiga; `uninstall` remove
  todas as `nexus-*` do Nexus e nenhuma outra; `doctor` confere se as skills do formato estão presentes.
- Os comandos nas skills saem com o caminho real do Nexus, sem marcadores para a IA adivinhar.
- **Correção:** `CLAUDE.md`, `GEMINI.md` e `AGENTS.md` dispensam testes curtos de reservar GPU; a
  regra do Nexus exige reserva. Os guias passam a seguir a regra.

## 9. Como saber que funciona

- **Testes automáticos:** os três formatos gerados (nomes, limites, sem marcador sobrando),
  instalação, troca de formato, remoção, diagnóstico, configurações, mudanças nas tarefas, escuta
  e freio. Usam sessões simuladas, sem nenhum modelo de IA e sem gastar cota.
- **Testes com agentes, versão enxuta:** só o que exige julgamento de uma IA, em modelo barato do
  Claude e com **teto de 30 execuções curtas**. Cenários sem skill vão agrupados (cerca de 4
  execuções), a escolha pela lista de descrições em 3, cada skill em 1 cenário (10) e a autonomia
  sob pressa em 3. O resto é reserva para corrigir e repetir. Avalia-se:
  - **escolha:** só pela lista de descrições, a IA escolhe a skill certa, inclusive nenhuma;
  - **decisão:** chama quando há sinal e fica sozinha quando não há;
  - **autonomia:** respeita os três níveis, mesmo sob pressa;
  - **divisão:** a tarefa delegada sai completa e sem sobreposição.
- **Bateria completa** (várias repetições, os outros dois formatos): fica para a etapa de agentes
  locais. Até lá, uma falha que só apareça em parte das vezes pode passar despercebida.
- Se, sem a skill, as IAs já acertarem um caso, a skill dele é reduzida ao que falta e isso é
  relatado ao usuário. Nenhuma sai do conjunto sem ele saber.
- **Limite:** os testes usam agentes Claude. Codex não está instalado nesta máquina, e o Antigravity
  não pode ser operado daqui; neles, confere-se só o local dos arquivos pela documentação oficial,
  e o usuário faz o teste real.

## 10. Documentação

README (skills, formatos, autonomia, roteirista, escuta e freio), `PROTOCOL.md` (cancelamento e
recusa de tarefa, escuta) e os três guias da raiz são atualizados junto com cada parte.

## 11. Fica a cargo de quem constrói

Organização dos arquivos-fonte e do gerador, nomes internos das configurações, visual dos campos
novos no painel, redação final das skills (guiada pelos testes) e a escolha dos cenários.

## 12. Etapa seguinte: agentes locais

Pendência registrada pelo usuário, para depois desta fase: tornar o Nexus compatível com IAs
executadas localmente, provavelmente por uma API local. Serve a dois fins: usar agentes locais de
verdade e rodar a bateria completa de testes das skills sem gastar cota. Terá desenho próprio.

Ponto de partida conhecido: o Ollama está instalado nesta máquina só com o `phi3:mini`, e a GPU é uma
RTX 3050 de 4 GB. Esse modelo é pequeno demais para julgar as skills: uma falha dele não diria se o
problema está na skill ou no modelo. A escolha do modelo faz parte dessa etapa.

## 13. Resultado da prova de escuta (2026-12-28)

| Ferramenta | Acorda | Janela livre durante a espera | Ao parar ou fechar |
|---|---|---|---|
| Antigravity App (Windows) | Sim | Só com um ajuste: a janela mostra "Working" e o que o usuário escreve vai para uma fila | O processo-pai do hook morre em até 5 s; a escuta percebe e sai |
| Claude Code | Documentado (`asyncRewake`); a conferir com o código definitivo | Sim, pela documentação | A conferir |
| Codex | Não testado (não instalado) | Desconhecido | Desconhecido |

**Ajuste no Antigravity:** a mensagem na fila aparece como arquivo em
`<artifactDirectoryPath>/.system_generated/messages/undelivered/`. A escuta observa essa pasta e,
ao ver um arquivo, devolve a vez; a mensagem do usuário foi atendida 0,2 s depois. A pasta não é
documentada: se mudar de lugar, a mensagem fica na fila até o usuário usar o botão de parar.
Os hooks foram recarregados sem reabrir a janela.
