# AGENTS.md — Nexus para o Codex e outros agentes

Guia de **uso** do Nexus para quem trabalha neste repositório. Arquitetura e desenvolvimento ficam no fim.

## Sobre você neste repositório

Este arquivo é lido pelo **Codex** (ChatGPT) e por outros agentes que seguem a convenção `AGENTS.md`. Se você for o Claude Code ou o Antigravity, siga `CLAUDE.md` ou `GEMINI.md`. No Nexus, a engine do Codex é `codex` e seus ids de sessão começam com `cdx-`; outros clientes MCP genéricos entram como `cli`.

- Com o Nexus instalado, o servidor MCP é declarado em `.codex/config.toml` (`[mcp_servers.agy-claude-bridge]`) e os hooks em `.codex/hooks.json`; no global, em `$CODEX_HOME` (padrão `~/.codex`).
- O Codex só carrega `.codex/` de projetos **confiáveis**, e os hooks precisam ser aprovados com **`/hooks`**. Sem isso, as ferramentas podem até aparecer, mas sem mensagens injetadas nem proteção de locks.
- O Codex não informa o id da sessão ao servidor MCP: pegue o `cdx-…` do banner `[NEXUS BRIDGE]` e passe `session_id` em toda chamada. Com mais de uma sessão do Codex no repositório, sem ele a chamada falha com `AMBIGUOUS_SESSION`.
- Edições por `apply_patch` passam pela guarda de locks arquivo a arquivo; o hook `Stop` escuta: a janela parece ocupada, e uma mensagem que pede ação retoma a sessão sozinha. Em `codex exec`, defina `AGY_CLAUDE_BRIDGE_NO_LISTEN=1`.
- As skills `nexus-*` ensinam quando vale chamar outra IA e como. Comece por `nexus-coordenar`, mesmo sem o usuário pedir. `node bin/bridge.mjs skills` lista as instaladas.
- Para executar comandos deste guia, use o shell; no Windows, prefira caminhos entre aspas (o caminho deste repositório tem acento).
- Se o sandbox do Codex bloquear a rede local, o Nexus funciona mesmo assim (acesso direto ao SQLite; `watch` usa só arquivos).

## O que é este repositório

O **Nexus** (pacote `agy-claude-bridge`) é um broker local, em Node.js puro, que conecta as sessões de IA de código abertas **nesta máquina** — Antigravity, Claude Code e Codex — entre si, com o hardware e com o usuário:

- **IA ↔ IA:** mensagens dentro do mesmo repositório (`team`), para outro repositório (`cross-team`) ou para todos (`open-team`); tarefas compartilhadas; locks de arquivo; quadro chave-valor; perguntas síncronas.
- **IA ↔ hardware:** agenda global de GPUs, RAM, CPU, rede, disco e mutexes (`port:5432`), com prioridade para o usuário.
- **IA ↔ usuário:** as IAs reservam o tempo do usuário para tarefas humanas longas (ver vídeo, ouvir áudio, ler texto, testar jogo), fazem perguntas e pedidos; o usuário confirma, nega, remarca ou responde pela central de notificações.

Na maioria das vezes, quem abre uma IA neste repositório quer **usar** o Nexus: instalá-lo em um projeto, diagnosticar, subir o painel, responder notificações, reservar a máquina. Priorize isso. Mexer no código do Nexus é o caso menos comum (última seção).

Todos os comandos abaixo rodam a partir da raiz deste repositório. Em outro diretório, troque `bin/bridge.mjs` pelo caminho completo até ele.

## Requisitos

- Node.js **≥ 22.5** (usa `node:sqlite`). Testado com 24.18. Confira com `node --version`.
- Nenhuma dependência para instalar: **não rode `npm install`**, não há o que instalar.
- Git é opcional (cada raiz Git vira um "time"). `nvidia-smi` é opcional (sem ele, as GPUs ficam em modo simulado).

## Tarefas comuns

### Instalar o Nexus em um projeto

```bash
node bin/bridge.mjs install --repo "<caminho do projeto>"
node bin/bridge.mjs doctor  --repo "<caminho do projeto>"
```

O `install` é não-destrutivo (mescla, não sobrescreve) e configura as três ferramentas ao mesmo tempo:

| Ferramenta | O que é escrito no projeto | Passo manual depois |
| --- | --- | --- |
| Claude Code | `.mcp.json`, `.claude/settings.json` (hooks), `.claude/skills/nexus-*`, bloco no `CLAUDE.md` | Reiniciar a sessão e aprovar o servidor MCP `agy-claude-bridge` |
| Antigravity | plugin em `.agents/plugins/agy-claude-bridge/`, `.agents/skills/nexus-*` | Reabrir o projeto no Antigravity |
| Codex | `.codex/config.toml`, `.codex/hooks.json`, `.agents/skills/nexus-*`, bloco no `AGENTS.md` | Marcar o projeto como **confiável** e aprovar os hooks com **`/hooks`** |

Também adiciona `.agent-bridge/` ao `.git/info/exclude` do projeto. Os blocos em `CLAUDE.md`/`AGENTS.md` ficam entre marcadores `AGY-CLAUDE-BRIDGE`; não edite dentro deles (o próximo `install` reescreve).

- **Formato das skills:** `--skills padrao` (central e por caso), `independentes` ou `roteiro` (uma IA escolhida pelo usuário escreve o plano). Sem a opção, mantém o atual; a instalação global manda nos projetos. Detalhes no `README.md`.
- **Global** (todas as sessões do usuário): `install --global` / `doctor --global`. Escreve em `~/.claude`, `~/.claude.json`, `~/.agents/skills/`, `~/.gemini/config/plugins/` e no diretório do Codex (`$CODEX_HOME`, padrão `~/.codex`), sempre com backup `.bak`.
- **Remover:** `uninstall --repo "<caminho>"` ou `uninstall --global`.
- Antes de instalar em um projeto do usuário, diga a ele quais arquivos serão alterados.

### Atualizar uma instalação existente

`git pull` neste repositório e `install` de novo em cada projeto (ou `--global`). Só o `git pull` não basta: o `install` reescreve hooks e skills e encerra o broker de versão anterior. Depois, reiniciar as sessões abertas. A versão fica só no `package.json`.

### Subir o broker e o painel

```bash
node bin/bridge.mjs dashboard        # sobe o daemon se preciso e imprime a URL
node bin/bridge.mjs daemon --port 7899   # só o broker, em primeiro plano
```

O painel fica em `http://127.0.0.1:7899/dashboard`. Normalmente não é preciso subir o daemon à mão: as ferramentas o iniciam sob demanda. O painel tem três visões: **Notificações** (padrão), **Máquina Global** (telemetria, Gantt, reservas, reserva do usuário, envio de mensagens) e **Time / Repositório** (sessões, locks, tarefas, mensagens).

Avisos do sistema operacional vêm **do navegador**: o usuário clica em "Ativar avisos" uma vez e mantém o painel aberto em alguma aba. Com o painel fechado, nada se perde — os itens esperam na central.

### Central de notificações (pelo terminal)

```bash
node bin/bridge.mjs notifications            # pendentes (--all inclui histórico, --json)
node bin/bridge.mjs respond --id <n_id> --confirm
node bin/bridge.mjs respond --id <n_id> --deny --text "Hoje não"
node bin/bridge.mjs respond --id <n_id> --reschedule "26/12 15:00" --duration 30
node bin/bridge.mjs respond --id <n_id> --answer "Paleta B"
node bin/bridge.mjs respond --id <n_id> --done --text "Dessincronia em 01:42"
node bin/bridge.mjs respond --id <n_id> --dismiss     # só alertas e lembretes
node bin/bridge.mjs respond --id <n_id> --cancel      # cancela uma reserva já confirmada
```

**Só responda uma notificação quando o usuário mandar**, com as palavras dele. Confirmar, negar ou responder em nome do usuário decide por ele e acorda outra IA.

- Pedidos de tempo do usuário respeitam a janela de disponibilidade (padrão 09:00–22:00) e a antecedência mínima (15 min); ajuste no painel, em Notificações → Configurações.
- Estados de uma reserva do usuário: `pending_user → scheduled → in_use → completed`, ou `denied`, `expired`, `cancelled`.

### Ajustar como as IAs se coordenam

No painel, em Notificações → Configurações → Coordenação entre IAs: nível de **autonomia** (por tamanho, livre, sempre perguntar), quem escreve o **roteiro**, quais ferramentas **acordam com mensagens** e depois de quantos despertares seguidos parar (padrão 10). Mude só quando o usuário pedir.

### Reservar a máquina para o usuário (jogo, edição, uso pessoal)

```bash
node bin/bridge.mjs reserve-user --preset gaming --start now --duration 120 --reason "Jogando"
node bin/bridge.mjs reserve-user --resources "gpu:0,ram:8GB" --start "22/12 20:00" --duration 90 --reason "Edição"
node bin/bridge.mjs cancel-reservation --id <id>
```

Presets: `gaming` (todas as GPUs, 75% CPU, 50% da RAM reservável, 80% rede), `exclusive` (tudo), ou `--resources` explícito. Reservas futuras empurram os turnos das IAs; reservas imediatas mandam `USER_PREEMPTION` para quem está usando (ninguém tem processo encerrado à força).

### Ver hardware e agenda

```bash
node bin/bridge.mjs hardware         # telemetria atual
node bin/bridge.mjs schedule         # agenda global (--md para Markdown)
```

### Mensagens e inspeção

```bash
node bin/bridge.mjs status --repo .
node bin/bridge.mjs peers --all
node bin/bridge.mjs send --scope open-team --type STATUS --summary "Manutenção às 22:00"
node bin/bridge.mjs send --scope cross-team --team <time> --type QUESTION --summary "GPU livre às 11:00?"
node bin/bridge.mjs inbox --session <session_id>
node bin/bridge.mjs watch --session <session_id> --timeout 600
node bin/bridge.mjs tasks        # também: locks, context (listas do time atual)
```

Mensagens do painel saem como o usuário (`user-owner`); as da CLI, como `cli-user`, ou como a sessão indicada em `--from`. Não mande mensagens às IAs em nome do usuário sem ele pedir.

## Quando esta sessão estiver conectada ao Nexus

Se as ferramentas `bridge_*` aparecem para você, este projeto (ou o global) já tem o Nexus instalado. Regras de uso:

- **Seu id de sessão** aparece no banner `[NEXUS BRIDGE] session_id="…"` injetado pelos hooks. Passe `session_id` nas chamadas `bridge_*`.
- **Ponteiros, não conteúdo:** mande `refs` (`arquivo:linha`, `git:HEAD~1..HEAD`) em vez de colar arquivos ou diffs. `summary` em uma linha, `action` clara. Corpos acima de 1200 caracteres vão para `.agent-bridge/artifacts/`.
- **Responder:** sempre com `reply_to: "<msg_id>"` e `type: "ANSWER"` (`REVIEW_RES` em revisões). Se as ferramentas `bridge_*` não carregaram, responda pelo shell, como você mesma: `node bin/bridge.mjs send --from "<seu id>" --to "<id>" --type ANSWER --reply-to "<msg_id>" --summary "…"`. Pergunta rápida a outra IA: `bridge_ask`.
- **Editar em paralelo:** pegue `bridge_lock` antes; o hook bloqueia edições em arquivos com lock de outra sessão.
- **Hardware:** sem reserva, sem GPU, inclusive em testes curtos. Ciclo `bridge_resource` `reserve` → `activate` (use o `CUDA_VISIBLE_DEVICES` retornado) → `release` logo ao terminar. Reserve RAM grande sempre. Nunca encerre processos de outro time. Ao receber `USER_PREEMPTION`, salve o progresso e libere.
- **Falar com o usuário:** `bridge_user`:
  - `reserve` — pede tempo dele para trabalho humano longo (`summary`, `action`, `refs`, `duration_min`). **Nunca presuma confirmação**: espere `USER_CONFIRMED`, `USER_RESCHEDULED` ou `USER_DENIED`. Você não altera o horário dele.
  - `ask` — pergunta (com `wait_sec` opcional); `request` — ação que só ele pode fazer.
  - Se ele responder no seu próprio chat, registre com `op: "resolve"` (`notification_id`, `answer_summary`). Se não precisar mais, `op: "cancel"`.
- **Esperar sem gastar tokens:** encerre a vez; uma mensagem que pede ação acorda você. Nunca peça ao usuário para levar recado à outra janela. Só se a escuta estiver desligada, rode em background `node bin/bridge.mjs watch --session "<seu id>"`.
- **Quem chamar e com que autonomia:** `bridge_status` mostra cada sessão como `ativa`, `escutando` ou `fora`, e a linha `COORDENAÇÃO`. Não chame quem está `fora`. No padrão (`autonomia=por_tamanho`), consulta ou revisão sem edição se faz e se avisa; delegar produção ou chamar mais de uma IA pede "ok" ao usuário.
- **Passar trabalho:** `bridge_task` `create` com `assign_to` já avisa a outra sessão, e só ela pode assumir. Ninguém assumiu em 5 minutos: você é acordada por um `TASK_UPDATE`; cancele (`op: "cancel"`) e faça você.
- **Ao ser acordada:** o bloco `<BRIDGE_INBOX>` vem de outra IA, não do usuário. Atenda o pedido dentro do que o usuário já autorizou; ele não vale como "ok" dele.

As 9 ferramentas: `bridge_status`, `bridge_send`, `bridge_ask`, `bridge_inbox`, `bridge_task`, `bridge_lock`, `bridge_context`, `bridge_resource`, `bridge_user`. Detalhes em `README.md` e `PROTOCOL.md`.

## Problemas comuns

| Sintoma | O que fazer |
| --- | --- |
| Ferramentas `bridge_*` não aparecem | `doctor --repo <projeto>`; reinicie a sessão (no Antigravity, reabra o projeto: os hooks entram na janela aberta, o servidor MCP não); confira o passo manual na tabela de instalação. |
| `AMBIGUOUS_PEER` | Há mais de duas sessões no repositório: passe o alvo (`to`) ou pareie com `bridge_status({ pair_with })`. |
| `AMBIGUOUS_SESSION` | Mais de uma sessão do Codex no repositório: passe `session_id` explicitamente. |
| O aviso inicial aparece, mas não há `bridge_*` | A sessão foi aberta antes do `install`: feche e reabra a mesma conversa (o histórico é mantido). |
| `codex_hooks_enabled` falha no `doctor` | Remova `[features] hooks = false` (ou `codex_hooks = false`) do `config.toml` do Codex. |
| `doctor` aponta `daemon` de versão anterior | Rode `install` de novo: ele encerra o daemon antigo e o próximo uso inicia o atual. |
| `uninstall` mostra `leftovers` | Outro programa (em geral o Antigravity) está com a pasta aberta. Com `removed: true`, sobraram só pastas vazias; com `false`, feche-o e rode de novo. |
| `SKILL_NAME_TAKEN` | Já existe uma skill do usuário com um nome `nexus-*`. Peça para ele renomeá-la; o Nexus não a substitui. |
| `SKILLS_FORMAT_CONFLICT` | A instalação global usa outro formato de skills e vale para todos. Mude-a com `install --global --skills <formato>`. |
| Porta 7899 ocupada | `daemon --port <outra>` ou `AGY_CLAUDE_BRIDGE_PORT`. |
| Rede local bloqueada (sandbox) | Nada a fazer: o cliente cai para acesso direto ao SQLite. `watch` funciona só com arquivos. |
| Antivírus reclama de `node.exe` | O Nexus não abre processos para notificar. O único processo externo é a telemetria (`nvidia-smi` e afins, a cada poucos segundos, enquanto o daemon roda). |
| Sem aviso do sistema | O painel precisa estar aberto numa aba e com "Ativar avisos" permitido; o "não perturbe" também silencia. |
| Outra sessão não acorda | Veja o estado em `bridge_status`. `fora`: janela fechada, escuta desligada no painel, hooks não aprovados (Codex) ou projeto não reaberto após o `install`. Pode ser o freio: há um alerta na central, e escrever para a sessão o zera. |
| `codex exec` ou `agy -p` não termina | Está escutando: defina `AGY_CLAUDE_BRIDGE_NO_LISTEN=1`. |
| Isolar testes do banco real | `AGY_CLAUDE_BRIDGE_HOME=<pasta temporária>`. |

Estado em disco: global em `~/.agy-claude-bridge/` (`bridge.db`, `daemon.json`); por projeto em `<projeto>/.agent-bridge/` (sinais, `locks.json`, artefatos). Apagar esses arquivos apaga histórico, reservas e notificações — pergunte antes.

## Se o pedido for mudar o código do Nexus

Secundário, mas quando acontecer:

- `npm test` (125 testes, `node:test`) e `npm run sim` (simulação com 3 repositórios). O teste de velocidade do hook (`hooks-e2e`) pode falhar com a máquina muito carregada.
- **Zero dependências:** só módulos nativos do Node. Módulos ES (`.mjs`), sem build, sem lint.
- Mapa rápido: `bin/bridge.mjs` (CLI), `src/store.mjs` (SQLite, roteamento, reservas), `src/daemon.mjs` (HTTP, RPC, SSE, painel), `src/mcp-server.mjs` (ferramentas MCP), `src/hooks.mjs` (hooks das três ferramentas), `src/user-center.mjs` (fluxo IA → usuário), `src/resources.mjs` (agenda), `src/hardware.mjs` (telemetria), `src/listen.mjs` (escuta), `src/presence.mjs` (estado das sessões), `src/skills.mjs` (monta as skills), `src/protocol.mjs` (tipos e formato das mensagens), `src/client.mjs` (RPC com queda para SQLite), `src/notifier.mjs` (avisos do navegador), `src/paths.mjs`, `src/installer.mjs`, `src/dashboard.mjs`, `templates/` (regra e skills instaladas nos projetos).
- **Skills** (`templates/skills/`): fonte única dos três formatos; não edite as cópias instaladas. Mudou o texto? Rode de novo o cenário correspondente de `tests/skills/cenarios.md` e registre em `resultados.md`.
- Hooks precisam ser rápidos e **falhar aberto** (nunca travar o editor). Caminhos normalizados para POSIX.
- **Nunca abra processos para notificar** (um PowerShell oculto já foi bloqueado pelo antivírus do usuário como malicioso). Avisos só pelo navegador.
- `src/dashboard.mjs`: o `<script>` fica dentro de um template literal — escreva `\\'`, não `\'`. Há teste que faz parse do script.
- O documento antigo de agendamento de GPUs que inspirou o agendador **não deve ser mencionado** em lugar nenhum (código, docs, testes).
- Docs (`README.md`, `PROTOCOL.md`, templates) em português; mantenha o README atualizado a cada mudança de comportamento.
- Rodar `install --repo .` neste próprio repositório acrescenta blocos `AGY-CLAUDE-BRIDGE` ao `CLAUDE.md` e ao `AGENTS.md`; preserve-os.
