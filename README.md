# Nexus

Nexus (`agy-claude-bridge`) é uma ponte via Model Context Protocol (MCP), coordenador multi-time e escalonador global de recursos de hardware para colaboração local entre sessões do **Antigravity**, do **Claude Code** e do **Codex** (ChatGPT) — e entre essas IAs e **você**: elas podem reservar seu tempo para tarefas humanas longas, fazer perguntas e pedidos por uma central de notificações, e você confirma, nega, remarca ou responde. Uma mensagem acorda a sessão parada que a recebe, e um conjunto de **skills** ensina cada IA quando vale chamar outra e como fazer isso, sem você pedir.

Tudo roda na sua máquina, em Node.js (22.5 ou mais novo), sem nenhuma dependência para instalar. Versão atual: **1.2.4**.

## Motivação

Executar múltiplas sessões de agentes de código no mesmo computador expõe seis limitações operacionais recorrentes:

1. **Isolamento de contexto**: sessões paralelas do Antigravity, do Claude Code e do Codex não compartilham estado, contratos ou decisões técnicas sem intervenção manual do usuário.
2. **Conflitos de escrita**: edições simultâneas nos mesmos arquivos ou diretórios sobrescrevem trabalho entre agentes.
3. **Desperdício de tokens**: colar arquivos inteiros ou diffs extensos em mensagens e fazer polling em loop consome a janela de contexto rapidamente.
4. **Contenção de hardware entre repositórios**: times independentes trabalhando em repositórios distintos disputam GPUs, memória RAM, CPU, disco e banda de rede sem coordenação transacional.
5. **Falta de um canal IA → usuário**: quando uma IA precisa que você assista a um vídeo, ouça um áudio, leia um texto, teste um jogo ou simplesmente responda uma dúvida, ela só pode esperar que você volte ao chat dela.
6. **Coordenação manual**: sem um canal que acorde a outra sessão, é você quem leva recados de janela em janela e decide quando vale uma segunda opinião.

O Nexus resolve esses problemas com um broker local único, persistência ACID em SQLite WAL, injeção reativa via lifecycle hooks, um escalonador de recursos físicos com prioridade para o usuário, escuta que acorda sessões paradas e skills que ensinam quando chamar outra IA.

## Começo rápido

Você precisa do Node.js `>= 22.5.0` e de duas ou mais sessões de Claude Code, Antigravity ou Codex, iguais ou diferentes:

```bash
git clone https://github.com/Attili0/Nexus.git
cd Nexus
node bin/bridge.mjs install --repo "/caminho/do/projeto"
node bin/bridge.mjs doctor --repo "/caminho/do/projeto"
```

Depois, uma única vez por projeto:

- **Claude Code**: reinicie a sessão e aprove o servidor MCP `agy-claude-bridge`.
- **Antigravity**: reabra o projeto. Sem isso, a janela já aberta recebe mensagens, mas não tem as ferramentas `bridge_*` para responder.
- **Codex**: marque o projeto como confiável e aprove os hooks com `/hooks`.

Mande uma primeira mensagem em cada janela, para a sessão se registrar e passar a escutar quando terminar a vez. Daí em diante, peça o trabalho normalmente. Se valer a pena, a IA chama a outra sozinha, avisa você ou pede "ok", conforme a [autonomia](#skills-de-coordenação) escolhida. Para acompanhar e ajustar:

```bash
node bin/bridge.mjs dashboard
```

## Funcionalidades

### Mensageria e escopos

Cada repositório Git corresponde a um time identificado por `team_name` e `repo_key` (hash SHA-256 do caminho real):

- **`team`** (padrão): tráfego estritamente isolado dentro do repositório. Com 1 sessão Antigravity e 1 sessão Claude Code, o roteamento é automático; sessões do Codex (`cdx-*`) são endereçadas pelo id ou pelo apelido. Com múltiplas sessões no mesmo repositório, a guarda `AMBIGUOUS_PEER` bloqueia envios sem alvo explícito ou pareamento via `bridge_status({ pair_with })`.
- **`cross-team`**: entrega direcionada exclusivamente a um time específico (`target_team` ou `to: "team:<nome>"`), sem propagação para os demais repositórios ativos.
- **`open-team`**: broadcast global para todas as sessões ativas em todos os repositórios da máquina.

### Escuta: a mensagem acorda a sessão

Quando uma sessão termina a vez, um hook continua esperando por mensagens. Chegando uma que pede ação (pergunta, tarefa, pedido de revisão, resposta), a sessão retoma o trabalho sozinha: você não precisa ir até a janela. Avisos comuns (`STATUS`) não acordam ninguém; são lidos na próxima vez que a sessão trabalhar.

- **Claude Code**: a espera roda em segundo plano (`asyncRewake`); a janela fica livre.
- **Codex e Antigravity**: a espera acontece dentro do hook `Stop`, e a janela mostra que está "trabalhando" enquanto escuta. No Antigravity, se você escrever, o Nexus devolve a vez em menos de um segundo.
- **Estados** em `bridge_status`: `ativa`, `escutando` ou `fora` (fechada, ou com a escuta desligada). As skills mandam não chamar quem está `fora`.
- **Tarefa sem dona**: se ninguém assumir uma tarefa delegada em 5 minutos, quem criou é acordada para cancelar e seguir sozinha.
- **Freio**: depois de **10** despertares seguidos sem você falar com a sessão, ela para de acordar e um aviso aparece na central. Escrever para ela zera a contagem.
- **Configuração**: no painel, em Notificações → Configurações → Coordenação entre IAs, você desliga a escuta por ferramenta e muda o limite.
- **Sem janela** (`codex exec`, `agy -p`, scripts): defina `AGY_CLAUDE_BRIDGE_NO_LISTEN=1`; sem isso, o comando não termina enquanto escuta.

Verificado: em uma janela real do Antigravity e no Claude Code real (2.1.358, com um modelo simulado no lugar do Claude), a sessão parada acordou em menos de meio segundo. O Codex ainda não foi testado em uma janela real; segue a documentação oficial dele. O Antigravity não escuta enquanto houver um processo em segundo plano aberto na conversa (por exemplo, um servidor de desenvolvimento). Detectar que você escreveu no Antigravity depende de uma pasta interna não documentada; se ela mudar em uma atualização, use o botão de parar antes de escrever, ou desligue a escuta dele.

### Skills de coordenação

O `install` coloca skills no projeto e lista cada uma, com a finalidade, em `CLAUDE.md`, `AGENTS.md` e nas regras do Antigravity, com a instrução de consultá-las **mesmo sem o usuário pedir**.

| Skill | Finalidade |
| --- | --- |
| `nexus-coordenar` | Decidir se vale chamar outra IA, com que autonomia e como passar a tarefa |
| `nexus-desenvolver` | Criar funcionalidades, telas, APIs ou sistemas |
| `nexus-depurar` | Achar a causa de erro, falha intermitente ou lentidão |
| `nexus-refatorar` | Melhorar código sem mudar o que ele faz |
| `nexus-revisar` | Conferir código, texto, plano ou decisão já pronto |
| `nexus-pesquisar` | Responder com fontes: artigos, documentação, comparações |
| `nexus-seguranca` | Procurar e confirmar vulnerabilidades com autorização |
| `nexus-experimentos` | Treinar modelos, comparar configurações e medir desempenho |
| `nexus-conteudo` | Produzir ou avaliar vídeo, áudio, texto, imagem ou jogo |

**Formatos** (`install --skills <formato>`):

| Formato | O que instala | Quando escolher |
| --- | --- | --- |
| `padrao` | Uma central e oito por caso, curtas, que apontam para ela | Recomendado |
| `independentes` | As mesmas nove, cada uma completa | A IA costuma não abrir a central; custa mais tokens |
| `roteiro` | A central e `nexus-roteirizar` | Você quer que uma IA escolhida por você planeje cada trabalho dividido |

Sem `--skills`, o `install` mantém o formato atual. Se houver instalação global, o formato dela vale para todos os projetos, que não recebem cópia.

**Autonomia** (painel, em Coordenação entre IAs):

| Nível | Consulta ou revisão a uma IA, sem edição | Delegar produção, ou chamar mais de uma |
| --- | --- | --- |
| **Por tamanho** (padrão) | Faz e avisa | Mostra o plano e pede "ok" |
| **Livre** | Faz e avisa | Faz e avisa |
| **Sempre perguntar** | Pede "ok" | Pede "ok" |

As skills orientam; o Nexus não impede uma IA de ignorá-las. Os testes com agentes, com a linha de base sem skill, estão em [`tests/skills/resultados.md`](tests/skills/resultados.md).

### Escalonador global de recursos (`__machine__`)

Coordena recursos compartilhados por meio de transações SQLite ACID, respeitando o modelo de concorrência específico de cada recurso:

| Recurso | Especificador | Modelo | Comportamento |
| --- | --- | --- | --- |
| GPUs | `gpu:0`, `gpu:1`, `gpu:all`, `gpu:auto` | Exclusivo por unidade | Alocação elástica `1_or_2`: usa 2 GPUs quando não há concorrência, ou 1 GPU quando outro time também demanda GPU (exceto se a estimativa em 1 placa exceder 180 min). Retorna `CUDA_VISIBLE_DEVICES`. |
| RAM | `ram:8GB`, `ram:12288MB` | Aditivo finito | Impede que a soma de reservas sobrepostas ultrapasse `reservableMb` (`total - max(2 GB, 15%)`), evitando erros de falta de memória (OOM). |
| CPU | `cpu:8`, `cpu:heavy` | Aditivo compartilhável | Tarefas leves dispensam reserva; cargas intensas reservam núcleos lógicos (`heavy` = 75%). |
| Rede | `net:80`, `net:heavy` | Compartilhável (`0-100%`) | Permite paralelismo natural; reservas protegem downloads/uploads volumosos e uso pessoal. |
| Disco I/O | `disk:80`, `disk:heavy` | Compartilhável (`0-100%`) | Reserva para rajadas intensas de leitura/escrita. |
| Mutex nomeado | `port:5432`, `custom:<nome>` | Exclusivo (`capacidade = 1`) | Evita colisões de portas e serviços locais entre repositórios. |

Regras operacionais automatizadas:

- **Gap-packing (`start_at: "auto"`)**: seleciona o primeiro intervalo livre que comporte a duração inteira sem deslocar reservas existentes.
- **Lembretes automáticos**: emite `RESOURCE_REMINDER` 10 min antes do início e 30 min antes do fim (10 min para turnos menores que 2 horas).
- **Extensão emergencial (`extend`)**: recalcula em cascata apenas as reservas afetadas preservando ordem e duração, notificando os times deslocados (`RESOURCE_DELAYED`). Bloqueada contra invasão de reservas do usuário.
- **Handoff multi-GPU (`release`)**: notifica a próxima sessão da fila (`RESOURCE_HANDOFF`) indicando se todos os recursos necessários já estão livres ou quais ainda aguardam liberação.
- **Coleta de reservas abandonadas (`sweep`)**: após 15 min de atraso no início ou após o término expirado, envia `RESOURCE_CHALLENGE`. Após 10 min sem resposta e confirmação de ociosidade via `nvidia-smi`, recolhe a reserva sem encerrar processos externos.

### Reserva prioritária do usuário

Reservas criadas com `owner_type: "user"` (CLI `reserve-user` ou dashboard) recebem prioridade superior à de agentes:

- **`gaming`**: todas as GPUs, 75% de CPU, 50% da RAM reservável e 80% de banda de rede.
- **`exclusive`**: 100% dos recursos gerenciados.
- **`custom`**: combinação explícita de recursos (ex.: `gpu:0,ram:8GB`).

Reservas futuras deslocam automaticamente turnos agendados de agentes. Reservas imediatas em conflito com turnos ativos emitem `USER_PREEMPTION` urgente solicitando checkpoint e liberação, sem encerrar processos à força.

### Usuário como recurso

Quando uma IA precisa de **trabalho humano longo** — assistir a um vídeo, ouvir um áudio, ler um texto, testar um jogo — ela reserva o recurso `user` (capacidade 1) com `bridge_user({ op: "reserve", summary, action, refs, duration_min })`.

- O pedido nasce como **`pending_user`**: ocupa o horário como tentativa (duas IAs não pedem o mesmo horário), mas só vale depois que você decidir.
- Você **confirma**, **nega** ou **propõe outro horário** pela central, pela CLI ou pelo painel. Propor outro horário já confirma no novo horário; a IA é avisada e cancela se não servir. Depois de confirmar, você ainda pode **remarcar** ou **cancelar**.
- Disponibilidade: uma **janela diária** configurável (padrão **09:00–22:00**) e **antecedência mínima de 15 min**. Pedidos das IAs só caem inteiros dentro da janela e fora do "não perturbe"; se o horário pedido não cabe, o Nexus ajusta para o próximo horário válido. Horários escolhidos por você não sofrem essas restrições.
- No horário a reserva começa sozinha (`in_use`); você recebe um lembrete 10 min antes. Ao terminar, clique **Concluído** e escreva o resultado — ou responda no chat da própria ferramenta, e a IA registra com `bridge_user({ op: "resolve" })`.
- Estados: `pending_user → scheduled → in_use → completed`, ou `denied`, `expired` (o início passou sem resposta) e `cancelled`.
- A IA não mexe no seu horário: `activate`, `extend` e `release` de `bridge_resource` são recusados em reservas que contêm `user` (`USER_RESOURCE_READONLY`), a coleta de reservas abandonadas as ignora, e se uma reserva de jogo sua empurrar uma reserva de atenção, ela volta para confirmação.

As IAs recebem as decisões como mensagens comuns: `USER_CONFIRMED`, `USER_RESCHEDULED`, `USER_DENIED`, `USER_EXPIRED`, `USER_TIMEOUT` e `ANSWER` (com `reply_to`).

### Central de notificações

Aba **🔔 Notificações** do painel (aberta por padrão, com contador no sino e no título da aba):

- **Tipos**: pedidos de reserva do seu tempo, perguntas (`bridge_user op: "ask"`), pedidos de ação (`op: "request"`), lembretes e alertas.
- **Respostas**: cada cartão tem os botões do seu tipo (Confirmar / Negar / Propor horário; Responder; Feito / Recusar; Dispensar). Responder um item já fechado dá `NOTIFICATION_CLOSED` e não manda nada duplicado à IA. Um link `#n=<id>` abre direto no cartão.
- **Regras configuráveis**: mensagens comuns entre IAs viram alertas na central quando casam com uma regra (tipos, prioridade mínima, times). Padrão: todo `BLOCKER` e tudo com prioridade `urgent`.
- **Não perturbe**: um intervalo (padrão desligado, 23:00–08:00) em que nenhum aviso aparece; os itens continuam na central. As IAs também não podem marcar seu tempo nesse intervalo.
- **Aviso do sistema operacional**: clique em **Ativar avisos** uma vez; enquanto o painel estiver aberto em alguma aba, o navegador mostra a notificação nativa (no máximo uma a cada 5 s, agregando "3 novas notificações"). O Nexus em si **nunca abre processos** para notificar, o que evita alertas de antivírus. Com o painel fechado, nada se perde: os itens aparecem quando você abrir.

Pela CLI: `bridge notifications` lista os pendentes e `bridge respond --id <n_id> --confirm` responde.

### Entrega reativa tri-modal

1. **Lifecycle hooks (`PreInvocation`, `PostToolUse`, `Stop`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`)**: verificam arquivos de sinalização em `<repo>/.agent-bridge/signals/` antes de abrir SQLite ou HTTP. Quando não há mensagens pendentes, retornam `{}` imediatamente. O hook `PreToolUse` aplica bloqueios mútuos de edição usando `<repo>/.agent-bridge/locks.json` (no Codex, para cada arquivo do `apply_patch`). O `Stop` também escuta com a sessão parada (no Claude Code, em um hook separado); a entrega única de cada mensagem e o freio impedem laços.
2. **Long-polling e push**: `bridge_ask` aguarda `reply_to` na mesma chamada via `EventEmitter`; sessões Claude Code com channels habilitados recebem `notifications/claude/channel` via SSE.
3. **Espera sem rede (`bridge watch`)**: monitora `<repo>/.agent-bridge/signals/<session_id>.wake` exclusivamente via sistema de arquivos, encerrando com código `0` e imprimindo o bloco `<BRIDGE_INBOX>` quando chega uma mensagem. Compatível com sandboxes sem acesso à rede e sem consumo de tokens durante a espera.

### Dashboard local

Servido pelo broker em `http://127.0.0.1:7899/dashboard`:

- Visão **Notificações**: itens pendentes com os botões de resposta, histórico, e configurações (janela de disponibilidade, antecedência mínima, não perturbe, regras e coordenação entre IAs).
- Visão **Máquina Global (`__machine__`)**: telemetria ao vivo com gráficos SVG (GPUs com VRAM, temperatura, potência, PIDs e alerta de uso sem reserva; CPU total e por núcleo; RAM física e orçamento reservado; rede RX/TX Mbps e disco), linha do tempo Gantt (12h/24h/48h, com faixa USUÁRIO; pedidos aguardando você aparecem tracejados), tabela de reservas, perfis de demanda por time, formulário de reserva prioritária do usuário e envio de mensagens `open-team`/`cross-team` protegidos por token CSRF efêmero e checagem de origem localhost.
- Visão **Time / Repositório**: sessões, pareamentos, locks de arquivo, blackboard, tarefas e histórico de mensagens por repositório.

## Requisitos e Instalação

- Node.js `>= 22.5.0` (testado em Node.js `24.18.0` no Windows e `node:24-alpine` no Linux/Docker)
- Git (opcional, recomendado para isolamento por raiz de repositório)
- `nvidia-smi` (opcional, para telemetria física de GPUs NVIDIA; sem ele, o escalonador opera em modo simulado identificado explicitamente)

### Instalação por repositório

```bash
node "/caminho/para/Nexus/bin/bridge.mjs" install --repo "/caminho/do/projeto"
node "/caminho/para/Nexus/bin/bridge.mjs" doctor --repo "/caminho/do/projeto"
```

A instalação faz merge não-destrutivo em `.mcp.json`, `.claude/settings.json` e `CLAUDE.md` (Claude Code), cria o plugin nativo em `.agents/plugins/agy-claude-bridge/` (Antigravity), instala as skills em `.claude/skills/` e `.agents/skills/`, escreve a configuração do Codex (abaixo) e adiciona `.agent-bridge/` em `.git/info/exclude`. Se você já tiver uma skill própria com um nome usado pelo Nexus, a instalação para com `SKILL_NAME_TAKEN` antes de alterar qualquer arquivo.

### Codex (ChatGPT)

O mesmo `install` configura o Codex:

- `.codex/config.toml`: bloco marcado `# BEGIN/END AGY-CLAUDE-BRIDGE` com `[mcp_servers.agy-claude-bridge]` (`node bridge.mjs mcp --engine codex`); o resto do arquivo é preservado.
- `.codex/hooks.json`: hooks `SessionStart`, `UserPromptSubmit`, `PreToolUse` (matcher `^apply_patch$|Edit|Write`), `PostToolUse`, `Stop` e `SessionEnd`, mesclados com os seus.
- `AGENTS.md` na raiz: bloco com as regras do protocolo.

Depois de instalar, no Codex:

1. Marque o projeto como **confiável** (o Codex só carrega `.codex/` de projetos confiáveis).
2. Rode **`/hooks`** e aprove os hooks do Nexus.
3. Confira com `bridge doctor --repo .`: os checks `codex_mcp`, `codex_hooks`, `codex_agents_md` e `codex_hooks_enabled` devem passar (o último falha se `[features] hooks = false` estiver no `config.toml`).

O Codex não informa o id da sessão ao servidor MCP. O id `cdx-…` aparece no banner `[NEXUS BRIDGE]` injetado pelo hook; com mais de uma sessão do Codex no mesmo repositório, as ferramentas exigem `session_id` (`AMBIGUOUS_SESSION`).

### Atualizar

Baixe a versão nova e rode o `install` de novo em cada projeto (ou `install --global`):

```bash
git pull
node bin/bridge.mjs install --repo "/caminho/do/projeto"
```

O `install` reescreve só o que é do Nexus, troca a antiga skill `bridge-collab` pelas atuais e encerra o broker de versão anterior; o próximo uso inicia o novo. Só com `git pull`, o broker antigo continua no ar e recusa as ações novas (o `doctor` aponta isso no check `daemon`). Reinicie as sessões abertas ao terminar.

### Instalação global

Cria backups `.bak` antes de modificar configurações existentes em `~/.gemini`, `~/.claude` e `~/.claude.json`, instala as skills também em `~/.agents/skills/` e configura o Codex no diretório dele (`$CODEX_HOME`, padrão `~/.codex`: `config.toml`, `hooks.json`, `AGENTS.md`):

```bash
node "/caminho/para/Nexus/bin/bridge.mjs" install --global
node "/caminho/para/Nexus/bin/bridge.mjs" doctor --global
```

Em um projeto sem instalação própria, `doctor --repo` confere a instalação global. Sessões abertas antes do `install` recebem o aviso do Nexus, mas não têm as ferramentas `bridge_*`: feche e reabra a conversa. Em pasta sem Git, a sessão continua no mesmo projeto quando o shell entra numa subpasta ou sobe à pasta de cima; ao voltar a um repositório já visitado, ela volta ao time dele.

### Remoção

```bash
node "/caminho/para/Nexus/bin/bridge.mjs" uninstall --repo "/caminho/do/projeto"
# ou
node "/caminho/para/Nexus/bin/bridge.mjs" uninstall --global
```

Pode ser feita com as ferramentas abertas. Se uma delas estiver usando uma pasta, o resto é removido e o comando lista em `leftovers` o que apagar depois.

## Referência Rápida

### Ferramentas MCP (9)

| Ferramenta | Descrição |
| --- | --- |
| `bridge_status` | Registra/atualiza a sessão, mostra o estado de cada sessão e a linha `COORDENAÇÃO` (autonomia, roteirista, formato), define `team_name`/`gpu_requirement`, realiza pareamento 1:1 (`pair_with`) ou lista times e reservas (`scope: "machine"`). |
| `bridge_send` | Envia mensagens nos escopos `team`, `cross-team` (`target_team`) ou `open-team` usando `refs` em vez de colar código. |
| `bridge_ask` | Envia uma mensagem e aguarda `reply_to` de forma síncrona via *long-polling*. |
| `bridge_inbox` | Consome mensagens pendentes da sessão (com `wait_sec` opcional). |
| `bridge_task` | Gerencia tarefas compartilhadas (`create`, `claim`, `submit`, `review`, `cancel`, `list`) com notificações automáticas nas transições. Tarefa com destinatário só pode ser assumida por ele; se a outra sessão não puder ser avisada, a resposta traz `AVISO`. |
| `bridge_lock` | Gerencia leases de arquivo/diretório (`scope: "repo"`, aplicados em `PreToolUse`) ou mutexes globais (`scope: "global"`). |
| `bridge_context` | Quadro chave-valor versionado por repositório (`scope: "repo"`) ou global (`scope: "global"`) com verificação otimista (`expected_version`). |
| `bridge_resource` | Coordena hardware da máquina: `hardware`, `profile`, `reserve`, `activate`, `release`, `cancel`, `extend`, `schedule` e `sweep`. |
| `bridge_user` | Fala com você: `reserve` (reserva seu tempo; você confirma), `ask` (pergunta, com `wait_sec` opcional), `request` (pedido de ação), `resolve` (registra resposta dada no chat), `cancel` e `list`. |

### Comandos CLI

```bash
# Broker e painel web
node bin/bridge.mjs daemon --port 7899
node bin/bridge.mjs dashboard

# Skills instaladas e formato
node bin/bridge.mjs skills --repo .
node bin/bridge.mjs install --repo "<projeto>" --skills roteiro

# Hardware e agenda global
node bin/bridge.mjs hardware
node bin/bridge.mjs schedule
node bin/bridge.mjs schedule --md

# Reserva prioritária do usuário
node bin/bridge.mjs reserve-user --preset gaming --start now --duration 120 --reason "Jogando"
node bin/bridge.mjs reserve-user --resources "gpu:0,ram:8GB" --start "22/12 20:00" --duration 90 --reason "Edição"
node bin/bridge.mjs cancel-reservation --id <id>

# Central de notificações
node bin/bridge.mjs notifications              # pendentes (--all para histórico, --json)
node bin/bridge.mjs respond --id <n_id> --confirm
node bin/bridge.mjs respond --id <n_id> --reschedule "26/12 15:00" --duration 30
node bin/bridge.mjs respond --id <n_id> --answer "Paleta B"
node bin/bridge.mjs respond --id <n_id> --done --text "Dessincronia em 01:42"

# Mensageria e inspeção
node bin/bridge.mjs status --repo .
node bin/bridge.mjs peers --all
node bin/bridge.mjs send --scope cross-team --team medlep --type QUESTION --summary "GPU 2 livre às 11:00?"
node bin/bridge.mjs send --scope open-team --type STATUS --summary "Manutenção às 22:00"
node bin/bridge.mjs inbox --session <session_id>
node bin/bridge.mjs watch --session <session_id> --timeout 600
```

## Protocolo e Eficiência de Tokens

As mensagens utilizam formato micro-wire com omissão de campos vazios e referências a arquivo/linha (`refs`) em vez de conteúdo bruto:

```text
<BRIDGE_INBOX to="agy-1bbc6037" count="1">
[BRIDGE #m_0042 from:cc-9a81(claude/executor) type:REVIEW_REQ pri:high task:#t_1]
SUMMARY: Rotação de refresh token implementada; 18/18 testes passando
REFS: src/auth/refresh.mjs:10-95, tests/auth.test.mjs:1-70
ACTION: Revisar proteção contra replay em rotateToken() e aprovar #t_1
</BRIDGE_INBOX>
```

Corpos com mais de 1200 caracteres são gravados automaticamente em `<repo>/.agent-bridge/artifacts/<msg_id>.md` e substituídos na mensagem por uma prévia de 360 caracteres e o caminho do arquivo. Em simulação com relatório de 13 KB, o volume transmitido caiu de 14.949 B para 2.264 B (85% de redução).

A especificação completa do protocolo e das regras operacionais está em [PROTOCOL.md](PROTOCOL.md).

## Arquitetura

```text
+---------------------+   +---------------------+   +---------------------+
| Antigravity Session |   | Claude Code Session |   |    Codex Session    |
| MCP stdio + hooks   |   | MCP stdio + hooks   |   | MCP stdio + hooks   |
| protojson           |   | JSON + channel      |   | JSON (apply_patch)  |
+----------+----------+   +----------+----------+   +----------+----------+
           +-------------------------+-------------------------+
                                     |
                                     v
                +---------------------------------------+
                |     Nexus Broker Daemon (127.0.0.1)   |
                |   HTTP RPC / SSE / Streamable /mcp    |
                |   SQLite WAL  |  HardwareMonitor      |
                |   Dashboard Web (/dashboard)          |
                +------------------+--------------------+
                                   |                     ^
                                   |                     |  confirma / responde
                                   |          +----------+-----------------+
                                   |          | Usuário: painel, central de |
                                   |          | notificações, aviso do SO   |
                                   |          | (pelo navegador) e CLI      |
                                   |          +----------------------------+
            +----------------------+----------------------+
            |                                             |
            v                                             v
+-----------------------+                     +-----------------------+
| <repo>/.agent-bridge/ |                     | Escopo __machine__    |
|  signals/*.wake       |                     |  GPUs, RAM, CPU,      |
|  locks.json           |                     |  Rede, Disco, Mutex   |
|  artifacts/*.md       |                     |  Prioridade Usuário   |
+-----------------------+                     +-----------------------+
```

### Principais módulos

| Módulo | Responsabilidade |
| --- | --- |
| [`bin/bridge.mjs`](bin/bridge.mjs) | Ponto de entrada único da CLI (`daemon`, `mcp`, `hook`, `watch`, `install`, `skills`, `uninstall`, `doctor`, `hardware`, `schedule`, `reserve-user`, `cancel-reservation`, `notifications`, `respond`, `send`, `inbox`, `status`, `peers`, `tasks`, `locks`, `context`, `dashboard`). |
| [`src/paths.mjs`](src/paths.mjs) | Detecção da raiz Git (incluindo *worktrees*), normalização multiplataforma Windows/Linux e manutenção de `.git/info/exclude` para `.agent-bridge/`. |
| [`src/protocol.mjs`](src/protocol.mjs) | Formato micro-wire compacto, tipos de mensagem, offloading automático de corpos acima de 1200 caracteres e cálculo de compressão. |
| [`src/store.mjs`](src/store.mjs) | Persistência SQLite WAL: sessões, pareamento 1:1, roteamento `team`/`cross-team`/`open-team`, FSM de tarefas, locks, blackboard versionado e reservas de hardware. |
| [`src/resources.mjs`](src/resources.mjs) | Parser de especificações de recursos e horários, seleção elástica de GPUs (`1_or_2`), *gap-packing*, *ripple extend*, *handoff* multi-GPU, coleta de reservas abandonadas e exportação Markdown. |
| [`src/hardware.mjs`](src/hardware.mjs) | Telemetria local com cache de 2s: CPU total e por núcleo, RAM física e reservável, disco (`fs.statfsSync`), rede RX/TX Mbps e GPUs NVIDIA + processos CUDA (`nvidia-smi`). |
| [`src/daemon.mjs`](src/daemon.mjs) | Broker local HTTP/SSE com *long-polling* via `EventEmitter`, ticker de lembretes (T-10m/T-30m), endpoint `/api/machine` e proteção CSRF nos endpoints do dashboard. |
| [`src/client.mjs`](src/client.mjs) | Cliente RPC com inicialização sob demanda do daemon e fallback direto para SQLite em ambientes com rede local restrita. |
| [`src/mcp-server.mjs`](src/mcp-server.mjs) | Servidor MCP stdio/HTTP expondo 9 ferramentas (incluindo `bridge_user`) e push `notifications/claude/channel`; recusa adivinhar a sessão do Codex (`AMBIGUOUS_SESSION`). |
| [`src/hooks.mjs`](src/hooks.mjs) | Handlers de lifecycle hooks para Antigravity (protojson estrito), Claude Code e Codex (mesmo formato `hookSpecificOutput`; no Codex, os arquivos do `apply_patch` passam pela guarda de locks) com *fast-path* baseado em arquivos de sinalização. |
| [`src/listen.mjs`](src/listen.mjs) | Escuta: espera por mensagens em uma sessão parada e a acorda, com freio de despertares seguidos. |
| [`src/presence.mjs`](src/presence.mjs) | Estado de cada sessão (`ativa`, `escutando`, `fora`) e a linha `COORDENAÇÃO` de `bridge_status`. |
| [`src/skills.mjs`](src/skills.mjs) | Monta as skills nos três formatos a partir de `templates/skills/` e detecta o formato instalado. |
| [`src/user-center.mjs`](src/user-center.mjs) | Fluxo IA → usuário: pedidos de reserva do seu tempo, perguntas e pedidos, respostas (confirmar, negar, remarcar, responder), transições por horário e regras de notificação. |
| [`src/notifier.mjs`](src/notifier.mjs) | Plano dos avisos nativos do navegador (agregação, intervalo mínimo, não perturbe). O Nexus **não abre processos** para notificar. |
| [`src/dashboard.mjs`](src/dashboard.mjs) | Interface web autocontida: central de notificações, monitoramento de hardware, linha do tempo Gantt (com faixa USUÁRIO), reservas do usuário e envio de mensagens cross-team/open-team. |
| [`src/installer.mjs`](src/installer.mjs) | Instalação, remoção e diagnóstico (`doctor`) não-destrutivos por repositório (`--repo`) ou global (`--global`, com backup `.bak`) para Antigravity, Claude Code e Codex. |

## Testes e Verificação

```bash
# Suíte unitária e de integração local (125 testes)
npm test

# Simulação multi-time (3 repositórios Git, processos MCP e de escuta reais, sem IA)
npm run sim

# Build e execução completa em container Linux (node:24-alpine)
docker build -t agy-claude-bridge-test .
docker run --rm agy-claude-bridge-test
```

Variáveis de ambiente suportadas para isolamento e simulação:

| Variável | Descrição |
| --- | --- |
| `AGY_CLAUDE_BRIDGE_HOME` | Diretório global alternativo para `bridge.db` e `daemon.json` (padrão: `~/.agy-claude-bridge`). |
| `AGY_CLAUDE_BRIDGE_PORT` | Porta TCP do broker daemon (padrão: `7899`). |
| `AGY_BRIDGE_GPU_COUNT` | Define explicitamente a quantidade de slots de GPU gerenciados. |
| `AGY_BRIDGE_RAM_RESERVABLE_MB` | Sobrescreve o limite de RAM reservável em MiB. |
| `AGY_CLAUDE_BRIDGE_NO_LISTEN` | `1` desliga a escuta neste processo; use em execuções sem janela (`codex exec`, `agy -p`). |
| `CODEX_HOME` | Diretório de configuração do Codex usado por `install --global` (padrão: `~/.codex`). |

## Licença

MIT.
