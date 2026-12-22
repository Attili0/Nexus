# Nexus

Nexus (`agy-claude-bridge`) é uma ponte bidirecional via Model Context Protocol (MCP), coordenador multi-time e escalonador global de recursos de hardware para colaboração local entre sessões do Antigravity e do Claude Code.

Implementado em Node.js 24+ sem dependências externas de runtime, utilizando exclusivamente módulos nativos (`node:sqlite`, `node:http`, `node:fs`, `node:crypto` e `node:test`).

## Motivação

Executar múltiplas sessões de agentes de código no mesmo computador expõe quatro limitações operacionais recorrentes:

1. **Isolamento de contexto**: sessões paralelas do Antigravity e do Claude Code não compartilham estado, contratos ou decisões técnicas sem intervenção manual do usuário.
2. **Conflitos de escrita**: edições simultâneas nos mesmos arquivos ou diretórios sobrescrevem trabalho entre agentes.
3. **Desperdício de tokens**: colar arquivos inteiros ou diffs extensos em mensagens e fazer polling em loop consome a janela de contexto rapidamente.
4. **Contenção de hardware entre repositórios**: times independentes trabalhando em repositórios distintos disputam GPUs, memória RAM, CPU, disco e banda de rede sem coordenação transacional.

O Nexus resolve esses problemas com um broker local único, persistência ACID em SQLite WAL, injeção reativa via lifecycle hooks e um escalonador de recursos físicos com prioridade para o usuário.

## Arquitetura

```text
+-------------------------------+       +-------------------------------+
|       Antigravity Session     |       |      Claude Code Session      |
|  MCP stdio + hooks protojson  |       | MCP stdio + claude/channel    |
+---------------+---------------+       | + hooks JSON                  |
                |                       +---------------+---------------+
                +------------------+--------------------+
                                   |
                                   v
                +---------------------------------------+
                |     Nexus Broker Daemon (127.0.0.1)   |
                |   HTTP RPC / SSE / Streamable /mcp    |
                |   SQLite WAL  |  HardwareMonitor      |
                |   Dashboard Web (/dashboard)          |
                +------------------+--------------------+
                                   |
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
| [`bin/bridge.mjs`](bin/bridge.mjs) | Ponto de entrada único da CLI (`daemon`, `mcp`, `hook`, `watch`, `install`, `uninstall`, `doctor`, `hardware`, `schedule`, `reserve-user`, `send`, `status`, `peers`, `tasks`, `locks`, `context`, `dashboard`). |
| [`src/paths.mjs`](src/paths.mjs) | Detecção da raiz Git (incluindo *worktrees*), normalização multiplataforma Windows/Linux e manutenção de `.git/info/exclude` para `.agent-bridge/`. |
| [`src/protocol.mjs`](src/protocol.mjs) | Formato micro-wire compacto, tipos de mensagem, offloading automático de corpos acima de 1200 caracteres e cálculo de compressão. |
| [`src/store.mjs`](src/store.mjs) | Persistência SQLite WAL: sessões, pareamento 1:1, roteamento `team`/`cross-team`/`open-team`, FSM de tarefas, locks, blackboard versionado e reservas de hardware. |
| [`src/resources.mjs`](src/resources.mjs) | Parser de especificações de recursos e horários, seleção elástica de GPUs (`1_or_2`), *gap-packing*, *ripple extend*, *handoff* multi-GPU, coleta de reservas abandonadas e exportação Markdown. |
| [`src/hardware.mjs`](src/hardware.mjs) | Telemetria local com cache de 2s: CPU total e por núcleo, RAM física e reservável, disco (`fs.statfsSync`), rede RX/TX Mbps e GPUs NVIDIA + processos CUDA (`nvidia-smi`). |
| [`src/daemon.mjs`](src/daemon.mjs) | Broker local HTTP/SSE com *long-polling* via `EventEmitter`, ticker de lembretes (T-10m/T-30m), endpoint `/api/machine` e proteção CSRF nos endpoints do dashboard. |
| [`src/client.mjs`](src/client.mjs) | Cliente RPC com inicialização sob demanda do daemon e fallback direto para SQLite em ambientes com rede local restrita. |
| [`src/mcp-server.mjs`](src/mcp-server.mjs) | Servidor MCP stdio/HTTP expondo 8 ferramentas e push `notifications/claude/channel`. |
| [`src/hooks.mjs`](src/hooks.mjs) | Handlers de lifecycle hooks para Antigravity (protojson estrito) e Claude Code (`hookSpecificOutput`) com *fast-path* baseado em arquivos de sinalização. |
| [`src/dashboard.mjs`](src/dashboard.mjs) | Interface web autocontida para monitoramento de hardware, linha do tempo Gantt, reservas do usuário e envio de mensagens cross-team/open-team. |
| [`src/installer.mjs`](src/installer.mjs) | Instalação, remoção e diagnóstico (`doctor`) não-destrutivos por repositório (`--repo`) ou global (`--global`, com backup `.bak`). |

## Funcionalidades

### Mensageria e escopos

Cada repositório Git corresponde a um time identificado por `team_name` e `repo_key` (hash SHA-256 do caminho real):

- **`team`** (padrão): tráfego estritamente isolado dentro do repositório. Com 1 sessão Antigravity e 1 sessão Claude Code, o roteamento é automático. Com múltiplas sessões no mesmo repositório, a guarda `AMBIGUOUS_PEER` bloqueia envios sem alvo explícito ou pareamento via `bridge_status({ pair_with })`.
- **`cross-team`**: entrega direcionada exclusivamente a um time específico (`target_team` ou `to: "team:<nome>"`), sem propagação para os demais repositórios ativos.
- **`open-team`**: broadcast global para todas as sessões ativas em todos os repositórios da máquina.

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

### Entrega reativa tri-modal

1. **Lifecycle hooks (`PreInvocation`, `PostToolUse`, `Stop`, `UserPromptSubmit`, `SessionStart`)**: verificam arquivos de sinalização em `<repo>/.agent-bridge/signals/` antes de abrir SQLite ou HTTP. Quando não há mensagens pendentes, retornam `{}` imediatamente. O hook `PreToolUse` aplica bloqueios mútuos de edição usando `<repo>/.agent-bridge/locks.json`.
2. **Long-polling e push**: `bridge_ask` aguarda `reply_to` na mesma chamada via `EventEmitter`; sessões Claude Code com channels habilitados recebem `notifications/claude/channel` via SSE.
3. **Espera sem rede (`bridge watch`)**: monitora `<repo>/.agent-bridge/signals/<session_id>.wake` exclusivamente via sistema de arquivos, encerrando com código `0` e imprimindo o bloco `<BRIDGE_INBOX>` quando chega uma mensagem. Compatível com sandboxes sem acesso à rede e sem consumo de tokens durante a espera.

### Dashboard local

Servido pelo broker em `http://127.0.0.1:7899/dashboard`:

- Visão **Máquina Global (`__machine__`)**: telemetria ao vivo com gráficos SVG (GPUs com VRAM, temperatura, potência, PIDs e alerta de uso sem reserva; CPU total e por núcleo; RAM física e orçamento reservado; rede RX/TX Mbps e disco), linha do tempo Gantt (12h/24h/48h), tabela de reservas, perfis de demanda por time, formulário de reserva prioritária do usuário e envio de mensagens `open-team`/`cross-team` protegidos por token CSRF efêmero e checagem de origem localhost.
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

A instalação faz merge não-destrutivo em `.mcp.json`, `.claude/settings.json` e `CLAUDE.md`, cria o plugin nativo em `.agents/plugins/agy-claude-bridge/` e adiciona `.agent-bridge/` em `.git/info/exclude`.

### Instalação global

Cria backups `.bak` antes de modificar configurações existentes em `~/.gemini` e `~/.claude`:

```bash
node "/caminho/para/Nexus/bin/bridge.mjs" install --global
node "/caminho/para/Nexus/bin/bridge.mjs" doctor --global
```

### Remoção

```bash
node "/caminho/para/Nexus/bin/bridge.mjs" uninstall --repo "/caminho/do/projeto"
# ou
node "/caminho/para/Nexus/bin/bridge.mjs" uninstall --global
```

## Referência Rápida

### Ferramentas MCP (8)

| Ferramenta | Descrição |
| --- | --- |
| `bridge_status` | Registra/atualiza a sessão, define `team_name`/`gpu_requirement`, realiza pareamento 1:1 (`pair_with`) ou lista times e reservas (`scope: "machine"`). |
| `bridge_send` | Envia mensagens nos escopos `team`, `cross-team` (`target_team`) ou `open-team` usando `refs` em vez de colar código. |
| `bridge_ask` | Envia uma mensagem e aguarda `reply_to` de forma síncrona via *long-polling*. |
| `bridge_inbox` | Consome mensagens pendentes da sessão (com `wait_sec` opcional). |
| `bridge_task` | Gerencia tarefas compartilhadas (`create`, `claim`, `submit`, `review`, `list`) com notificações automáticas nas transições. |
| `bridge_lock` | Gerencia leases de arquivo/diretório (`scope: "repo"`, aplicados em `PreToolUse`) ou mutexes globais (`scope: "global"`). |
| `bridge_context` | Quadro chave-valor versionado por repositório (`scope: "repo"`) ou global (`scope: "global"`) com verificação otimista (`expected_version`). |
| `bridge_resource` | Coordena hardware da máquina: `hardware`, `profile`, `reserve`, `activate`, `release`, `cancel`, `extend`, `schedule` e `sweep`. |

### Comandos CLI

```bash
# Broker e painel web
node bin/bridge.mjs daemon --port 7899
node bin/bridge.mjs dashboard

# Hardware e agenda global
node bin/bridge.mjs hardware
node bin/bridge.mjs schedule
node bin/bridge.mjs schedule --md

# Reserva prioritária do usuário
node bin/bridge.mjs reserve-user --preset gaming --start now --duration 120 --reason "Jogando"
node bin/bridge.mjs reserve-user --resources "gpu:0,ram:8GB" --start "22/12 20:00" --duration 90 --reason "Edição"
node bin/bridge.mjs cancel-reservation --id <id>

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

## Testes e Verificação

```bash
# Suíte unitária e de integração local (14 testes)
npm test

# Simulação multi-time (3 repositórios Git simultâneos, 4 processos MCP stdio)
node tests/docker-simulation.mjs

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

## Licença

MIT.
