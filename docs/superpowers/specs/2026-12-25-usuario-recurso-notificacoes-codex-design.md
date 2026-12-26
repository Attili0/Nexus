# Design — Usuário como recurso, Central de Notificações e suporte ao Codex

Data: 2026-12-25 · Status: aprovado para planejamento após revisão

## 1. Intenção e porquê

O Nexus já integra IA ↔ IA (mensageria, tarefas, locks) e IA ↔ hardware (agendador
`__machine__`). Falta o terceiro eixo: **IA ↔ usuário**. Hoje o usuário só fala com as IAs
por broadcast e só reserva a máquina para si (jogos/uso pessoal); as IAs não têm como
**pedir o tempo do usuário**, **perguntar** ou **pedir algo** e receber a resposta.

Objetivo: que uma IA consiga planejar trabalho que depende de julgamento humano extenso
(analisar vídeos, textos, áudios, testar jogos) **sem travar** e **sem interromper o usuário
a qualquer hora** — o usuário decide quando, e tudo que precisa dele aparece num só lugar.

Em paralelo: suportar o **Codex** (ChatGPT) como terceira ferramenta, ao lado do
Antigravity e do Claude Code. E remover do projeto toda menção ao documento antigo de
gerenciamento de GPUs que serviu de inspiração.

## 2. Escopo em três partes (ordem de execução)

1. **Limpeza** — remover todas as menções ao documento antigo.
2. **Usuário como recurso + Central de Notificações** (2.1 e 2.2 do pedido).
3. **Suporte ao Codex.**

As partes 1 e 3 são independentes da 2. A documentação (README, PROTOCOL, templates) é
atualizada junto com cada parte.

## 3. Objetivos, não-objetivos, anti-objetivos

**Objetivos**
- IA solicita um horário do usuário; o usuário confirma, nega ou propõe outro horário,
  antes ou depois de confirmar; a IA é avisada de cada mudança.
- IA faz perguntas e pedidos ao usuário, com ou sem espera síncrona pela resposta.
- Central de notificações no painel, com ações e caixa de resposta por item, que retorna
  direto à sessão que perguntou (encadeado por `reply_to`).
- Aviso nativo (pelo navegador, com o painel aberto em uma aba) quando chega algo novo.
- Regras configuráveis pelo usuário sobre o que vira notificação, e "não perturbe" por horário.
- Codex com o mesmo nível de integração das outras duas ferramentas (MCP, hooks, regras,
  locks, entrega reativa).

**Não-objetivos**
- Sistema genérico de "engines" plugáveis para qualquer IA (Cursor, Gemini CLI, Aider...).
- Notificações por e-mail, celular ou API de Notification do navegador.
- Renomear o pacote `agy-claude-bridge`.
- Detecção real das capacidades da máquina (hoje `getDefaultMachineCaps` usa valores fixos/env) — fora do escopo.
- A IA remarcar o horário do usuário por conta própria.

**Anti-objetivos** (falhas mesmo se "funcionar")
- Reserva do usuário que se confirma sozinha, sem ação dele.
- Enxurrada de notificações / interromper fora das janelas que o usuário escolheu.
- Qualquer fluxo que encerre processos.
- Adicionar dependências externas de runtime.
- Hooks lentos ou que travem a ferramenta em caso de erro.

## 4. Restrições

- Node.js ≥ 22.5, só módulos nativos (`node:sqlite`, `node:http`, `node:child_process`...).
- Windows é a plataforma principal do usuário; Linux deve continuar funcionando (Docker).
- Hooks: fast-path por arquivo de sinal, falha aberta, < 20 ms quando nada pendente.
- Migração de banco **aditiva**: bancos existentes continuam válidos
  (`CREATE TABLE IF NOT EXISTS` + `ensureColumn` em `_migrateLegacySchema`).
- Endpoints de mutação do painel protegidos por CSRF + checagem de origem localhost (padrão atual).
- Testes com `node:test`; `npm test` deve continuar passando.

## 5. Abordagens consideradas (parte 2)

| | Abordagem | Prós | Contras |
|---|---|---|---|
| A | Tudo novo e separado (tabelas e agendador próprios para o usuário) | Isolamento | Duplica gap-packing, cascata, lembretes e conflito com reservas de jogo |
| B | Reaproveitar tudo (notificação = mensagem comum; reserva = reserva comum) | Menos código | Mensagens são "consumidas uma vez"; não guardam estado pendente/respondido/dispensado |
| **C** | **Híbrido** — agenda do usuário no agendador existente; notificações em tabela própria; respostas como mensagens comuns com `reply_to` | Reaproveita agendador e entrega; estado só onde é preciso | Uma tabela nova e alguns estados novos de reserva |

**Escolhida pelo usuário: C.**

Para o Codex só há um caminho sensato: terceira engine (`codex`) no mesmo modelo das
outras (MCP + hooks + arquivo de regras). Um sistema genérico de engines seria trabalho
sem uso real agora.

## 6. Parte 1 — Limpeza do documento antigo

Remover toda referência ao arquivo de regras antigo e à numeração "Regra N" derivada dele:

- `.gitignore` (linha 1).
- `PROTOCOL.md` (introdução, seção 2, rótulos "Regra 5/6/8/9/10/11/12").
- `src/resources.mjs` (comentários nas funções de GPU elástica e export Markdown).
- `tests/resources-multiteam.test.mjs` (comentário do caso de teste).
- Comentários/strings "Rule N" em `src/store.mjs`, `src/daemon.mjs` e na `description` da
  ferramenta `bridge_resource` em `src/mcp-server.mjs` (ex.: "Rule 6 ripple extend").
- `CLAUDE.md` local.

As regras continuam descritas pelo nome do comportamento (gap-packing, extensão em
cascata, handoff, coleta de reservas abandonadas, prioridade do usuário, lembretes).
Critério de pronto: `grep -rniE "gpus\.md|Regras? [0-9]|Rules? [0-9]"` (fora de `docs/superpowers/`) sem resultados.

## 7. Parte 2.1 — Usuário como recurso reservável

### 7.1 Modelo

- Novo recurso **`user`**, capacidade 1, tipo `user` (em `parseResourceSpecs`,
  `getResourceCapacity`, `inferKind`). O usuário faz uma coisa por vez.
- Os presets de reserva do próprio usuário (`gaming`, `exclusive`) passam a incluir `user`:
  enquanto o usuário está jogando, ele está indisponível para as IAs. `custom` inclui `user`
  apenas se o usuário listar.
- Reservas de atenção do usuário são criadas **pela IA** (`owner_type: 'agent'`,
  `session_id` da IA) e contêm **somente** o recurso `user` — não seguram hardware.
  Se a IA também precisar de GPU no mesmo período, faz uma reserva de hardware separada.

### 7.2 Estados

Novo estado `pending_user` em `resource_reservations.status`:

```
pending_user ──confirmar──► scheduled ──início──► in_use ──resposta/fim──► completed
     │  └─propor horário──► scheduled (no novo horário)
     ├──negar──► denied
     └──início passa sem resposta──► expired
scheduled/in_use ──usuário remarca──► scheduled (novo horário)
scheduled/in_use ──usuário ou IA cancela──► cancelled
```

- **Disponibilidade (decisão do usuário)**: uma **janela única diária** configurável no
  painel (`user_settings.availability = { from: "09:00", to: "22:00" }`, padrão 09:00–22:00)
  e **antecedência mínima de 15 min** (`min_lead_min = 15`, configurável). Pedidos de IA só
  podem cair inteiros dentro da janela, fora do `quiet_hours` e com início ≥ agora + 15 min.
  `start_at: "auto"` procura o primeiro slot que respeite isso (podendo ir para o dia
  seguinte); um `start_at` explícito que viole as regras é ajustado para o próximo slot
  válido e a resposta informa o ajuste. Os horários escolhidos **pelo usuário**
  (propor/remarcar) não sofrem essas restrições.
- `pending_user` **segura o slot do recurso `user`** como tentativa (para duas IAs não
  pedirem o mesmo horário), ou seja, entra nas checagens de capacidade (`listReservations`
  com `activeOnly` passa a incluir `pending_user`). Não segura hardware.
- **Propor outro horário** já vale como confirmação no novo horário: o usuário é a
  autoridade; a IA é avisada (`USER_RESCHEDULED`) e cancela se não servir. *(decisão do designer)*
- O novo horário proposto passa por `checkWindowCapacity` para o recurso `user`; conflito → erro mostrado no painel.
- `scheduled → in_use` acontece **automaticamente no horário de início** (ticker do
  daemon), pois quem executa é o usuário, não a IA. *(decisão do designer)*
- Fim: (a) usuário responde pela central ("Concluído" + texto) ou (b) a IA chama
  `bridge_user({ op: "resolve" })` depois que o usuário respondeu no chat da ferramenta.
  Ambos marcam `completed`. Se `end_at` passar sem resposta, marca `completed`, avisa a IA
  (`USER_TIMEOUT`) e o item da central continua respondível. *(decisão do designer)*
- `sweep` (coleta de reservas abandonadas) **ignora** reservas que contêm `user`.
- **A IA não altera reservas de atenção via `bridge_resource`**: `activate`, `extend` e
  `release` em reservas que contêm `user` são recusadas (`USER_RESOURCE_READONLY`); a IA só
  usa `bridge_user cancel`/`resolve`. Cascatas disparadas por `extend` de outras IAs tratam
  reservas de atenção como obstáculos fixos (não as movem). *(decisão do designer)*
- Reserva de jogo do usuário sobre uma reserva de atenção já `in_use`: a de atenção volta
  para `pending_user` no horário empurrado pela cascata, com nova notificação. *(decisão do designer)*
- **Transições temporizadas moram em `store.mjs`** (`advanceUserReservations(nowMs)`),
  chamadas pelo ticker do daemon **e** de forma preguiçosa em toda leitura relevante
  (`bridge_user`, `listReservations`, endpoints da central), para funcionar também no
  fallback SQLite sem daemon. O daemon só acrescenta a notificação nativa. *(decisão do designer)*
- Lembretes: o usuário recebe notificação 10 min antes do início de cada reserva
  confirmada; a IA recebe os lembretes atuais normalmente.
- Conflito com reserva de jogo criada depois: a cascata existente (`computeCascadeShifts`)
  empurra a reserva de atenção, que **volta para `pending_user`** no novo horário e gera
  nova notificação de confirmação (o usuário nunca tem compromisso movido em silêncio).

### 7.3 Ferramenta MCP `bridge_user` (9ª ferramenta)

```js
bridge_user({
  op: "reserve" | "ask" | "request" | "resolve" | "cancel" | "list",
  summary,            // 1 linha: o que é
  action,             // instruções para o usuário
  refs,               // arquivos/vídeos/links (pointer-first)
  body,               // detalhes (offload > 1200 chars, igual mensagens)
  duration_min,       // reserve
  start_at,           // reserve: "auto" | "now" | "+2h" | "DD/MM HH:MM" | ISO (preferência; usuário decide)
  priority,           // low|normal|high|urgent
  wait_sec,           // ask/request: espera síncrona pela resposta (long-poll, máx 300)
  notification_id,    // resolve/cancel
  answer_summary,     // resolve: resumo do que o usuário respondeu no chat
  session_id, repo_path
})
```

- `reserve`: cria reserva `pending_user` (gap-packing no recurso `user` se `start_at` = auto)
  + notificação `reservation_request`. Retorna `reservation_id`, `notification_id`, horário tentativo.
- `ask`: pergunta. `request`: pedido sem horário (ex.: "aprove o design em docs/x.md").
- `resolve`: a IA marca o item como respondido quando o usuário respondeu no chat da
  ferramenta; fecha a reserva associada como `completed`.
- `cancel`: a IA desiste; reserva → `cancelled`, notificação → `dismissed`.
- `list`: itens desta sessão e seus estados.

### 7.4 Novos tipos de mensagem (para a IA)

`USER_CONFIRMED`, `USER_DENIED`, `USER_RESCHEDULED`, `USER_EXPIRED`, `USER_TIMEOUT`;
respostas do usuário usam o tipo existente `ANSWER` com `reply_to` = id da mensagem de
origem. Todas saem de `user-owner` e chegam pelos caminhos atuais (hooks, `bridge_inbox`,
`bridge_ask`/`wait_sec`, push `claude/channel`).

## 8. Parte 2.2 — Central de Notificações

### 8.1 Dados

Tabela **`notifications`**:

| coluna | descrição |
|---|---|
| `id` | `n_xxxx` |
| `kind` | `reservation_request` · `question` · `request` · `reminder` · `alert` |
| `status` | `pending` · `confirmed` · `denied` · `answered` · `done` · `dismissed` · `expired` |
| `from_session`, `from_team`, `repo_key` | origem |
| `priority`, `summary`, `action`, `refs_json`, `body_inline`, `artifact_path` | conteúdo |
| `reservation_id` | para `reservation_request`/`reminder` |
| `origin_msg_id` | mensagem para `user-owner` criada junto (âncora do `reply_to`) |
| `reply_msg_id`, `response_text`, `responded_at` | resposta do usuário |
| `os_notified_at` | quando a notificação nativa foi disparada (NULL = pendente) |
| `created_at`, `updated_at` | |

Toda pergunta/pedido/reserva da IA cria **também** uma mensagem para `to_session =
'user-owner'` (histórico e encadeamento); a resposta do usuário é uma mensagem
`ANSWER` de `user-owner` para a sessão, com `reply_to = origin_msg_id`, o que faz
`findReply`/`bridge_ask` funcionarem sem mudança.

Tabela **`user_settings`** (chave/valor JSON) com `notification_rules`, `quiet_hours`, `availability` e `min_lead_min`.

### 8.2 O que vira notificação

- Sempre: itens de `bridge_user` (reserva, pergunta, pedido); lembrete 10 min antes de
  reserva de atenção confirmada; expiração/timeout.
- Configurável (regras do usuário), avaliadas em `sendMessage` para mensagens entre IAs:
  regra = `{ id, enabled, types[], min_priority, teams[], scopes[], os_notify }`.
  Padrão de fábrica: `BLOCKER` e qualquer prioridade `urgent` viram `alert`. Alertas são
  informativos (ação: Dispensar).
- `quiet_hours` (`{ enabled, from: "23:00", to: "08:00" }`) suprime a notificação nativa;
  o item aparece na central normalmente.

### 8.3 Aviso nativo pelo navegador (revisado em 2026-12-25)

> Revisão: a primeira versão abria um PowerShell escondido com comando codificado para
> mostrar o toast do Windows. O antivírus do usuário (Kaspersky) bloqueou como objeto
> malicioso — é o padrão clássico de malware. **Decisão do usuário: o aviso nativo vem do
> navegador; o Nexus nunca abre processos para notificar.**

- O painel pede permissão uma vez (botão "Ativar avisos") e usa a **Notification API** do
  navegador, que gera notificações nativas do sistema operacional.
- Funciona enquanto o painel estiver aberto em alguma aba (pode ficar fixada). Com o painel
  fechado, os itens esperam na central e são anunciados quando ele abrir.
- `src/notifier.mjs` exporta `planBrowserNotifications`, função pura (testada em Node) cujo
  código o painel embute: no "não perturbe" não mostra nada e marca como anunciado; menos de
  5 s desde o último aviso → adia; 1 item → `Nexus · <time>` + resumo, clique abre `#n=<id>`;
  vários → um único "<n> novas notificações". `tag` = id da notificação (o SO não duplica).
- `os_notified_at` marca o que já foi anunciado; o painel informa via
  `POST /api/ui/notifications/mark-notified` (CSRF), assim várias abas não repetem o aviso.
  `GET /api/notifications` devolve também `to_notify` e `quiet_now`.

### 8.4 Painel (dashboard)

- Cabeçalho: sino com contador de pendentes; título da aba `(<n>) Nexus`.
- Nova aba **"🔔 Notificações"** (primeira aba), com duas listas: **Pendentes** e **Histórico**.
  Abrir `#n=<id>` rola até o item e o destaca.
- Cartão por tipo:

```
[RESERVA] time: medlep · cc-9a81 · 45 min · qui 26/12 20:00–20:45   (aguardando)
  Assistir renders/cena3.mp4 e dizer se o áudio está dessincronizado
  REFS: renders/cena3.mp4
  [Confirmar] [Negar] [Propor horário: ____ ] 

[RESERVA] ... (confirmada)      [Remarcar: ____] [Cancelar] [Concluído + resposta]
[PERGUNTA] time · sessão         [ caixa de texto ............ ] [Responder]
[PEDIDO]   time · sessão         [Feito + nota] [Recusar]
[ALERTA]   time · sessão         [Dispensar]
```

- Linha do tempo Gantt ganha a raia **USUÁRIO** (`user`), com reservas pendentes em tracejado.
- Seção **Configurar notificações**: regras, não perturbe, janela de disponibilidade e antecedência mínima.
- Atualização ao vivo via SSE (novo evento `notification`).
- Endpoints novos:
  - `GET /api/notifications?status=pending|all` (inclui `to_notify` e `quiet_now`)
  - `POST /api/ui/notifications/mark-notified` `{ ids }` (CSRF)
  - `POST /api/ui/notifications/respond` `{ id, action: confirm|deny|reschedule|answer|done|dismiss|cancel, text?, start_at?, duration_min? }` (CSRF)
  - `GET /api/notification-settings`, `POST /api/ui/notification-settings` (CSRF)
- Correção junto: `/api/ui/send-message` deixa de usar `process.cwd()` do daemon como
  origem; mensagens do usuário usam o escopo `__machine__`.

### 8.5 CLI

```
bridge notifications [--all]
bridge respond --id <n_id> --confirm | --deny [--text ".."] | --reschedule "26/12 21:00" [--duration 45]
               | --answer "texto" | --done [--text ".."] | --dismiss
```

## 9. Parte 3 — Suporte ao Codex

Fatos verificados na documentação oficial do Codex (hooks, MCP, config):

- MCP stdio em `config.toml`: `[mcp_servers.<nome>] command = "..." args = [...]`; nível
  usuário `$CODEX_HOME/config.toml` (padrão `~/.codex`), nível projeto `.codex/config.toml`
  (carregado só em projetos confiáveis).
- Hooks em `hooks.json` (usuário `~/.codex/hooks.json`, projeto `.codex/hooks.json`),
  esquema `{ "hooks": { "<Evento>": [ { "matcher": "...", "hooks": [ { "type": "command", "command": "...", "timeout": 10 } ] } ] } }`.
  Eventos usados: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`.
- Entrada (stdin): `session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`,
  `stop_hook_active`. A ferramenta de edição é `apply_patch` (patch em `tool_input.command`).
- Saída: **mesmo formato do Claude Code** — `hookSpecificOutput.additionalContext`
  (SessionStart/UserPromptSubmit/PostToolUse), `hookSpecificOutput.permissionDecision: "deny"`
  (PreToolUse), `{ "decision": "block", "reason" }` (Stop gera continuação com o texto).
- Hooks novos/alterados precisam ser **aprovados pelo usuário** via `/hooks` no Codex
  antes de rodar (trust por hash).
- Hooks são **ativados por padrão** (desligáveis com `[features] hooks = false`;
  `codex_hooks` é alias obsoleto) e **suportados no Windows** (local de sistema
  `%ProgramData%\OpenAI\Codex\hooks.json`, campo opcional `commandWindows`). O `doctor`
  avisa se encontrar `hooks = false`.
- Não há variável de ambiente com o id da sessão para o servidor MCP.
- Instruções: `AGENTS.md` na raiz do repo e `$CODEX_HOME/AGENTS.md` global.

Design:

- Engine `codex`, ids `cdx-*` (`deriveSessionId`), aceito em todos os pontos que hoje
  aceitam `antigravity`/`claude` (CLI `--engine`, MCP, hooks, painel com selo próprio).
- `src/hooks.mjs`: o handler do Claude vira um handler "estilo Claude" parametrizado por
  engine e por extrator de caminhos alvo; o Codex usa o mesmo handler com:
  - extrator para `apply_patch`: lê as linhas `*** Add File: `, `*** Update File: `,
    `*** Delete File: ` e `*** Move to: ` do patch e checa **cada** caminho contra os locks;
  - `Stop`: se `stop_hook_active` for verdadeiro, não bloqueia de novo (evita laço).
- Servidor MCP com `--engine codex`: como não há env de sessão, usa o fluxo existente
  `get_latest_session(repo, 'codex')` (a sessão é registrada pelo hook `SessionStart`).
  O banner com o `session_id` é injetado pelo `SessionStart` via `additionalContext`
  (comportamento atual) e instrui o agente a sempre passá-lo. Se houver mais de uma sessão
  Codex ativa no repo e a chamada não trouxer `session_id`, o servidor MCP **recusa** com
  `AMBIGUOUS_SESSION` em vez de adivinhar. *(decisão do designer)*
- Instalador:
  - `--repo`: `.codex/config.toml` (bloco marcado `# BEGIN AGY-CLAUDE-BRIDGE` / `# END`,
    não destrutivo, escrito como texto TOML), `.codex/hooks.json` (merge por marcador
    `hook --engine codex`, igual ao do Claude), bloco marcado no `AGENTS.md` da raiz.
  - `--global`: o mesmo em `$CODEX_HOME` (padrão `~/.codex`), com backup `.bak`.
  - `uninstall` remove os três; `doctor` verifica os três e lembra de aprovar via `/hooks`
    e de marcar o projeto como confiável.
  - Matcher do `PreToolUse`: `^apply_patch$|Edit|Write`.
- Testes: hooks do Codex (contexto, deny com patch multi-arquivo, Stop com
  `stop_hook_active`), instalador/desinstalador/doctor do Codex em diretório temporário.

## 10. Documentação

- **README**: motivação e arquitetura com 3 ferramentas + usuário; tabela de módulos
  (`user-center.mjs`, `notifier.mjs`); seções novas "Usuário como recurso" e "Central de notificações";
  instalação do Codex (incluindo aprovação via `/hooks` e projeto confiável); referência
  MCP com 9 ferramentas; novos comandos CLI;
  contagem de testes atualizada.
- **PROTOCOL.md**: recurso `user`, estados de reserva, novos tipos de mensagem,
  regras de notificação; sem referência ao documento antigo.
- **templates/protocol-rule.md**: nova seção "Falando com o usuário" (quando usar
  `reserve`/`ask`/`request`, pointer-first, chamar `resolve` quando o usuário responder no chat).
- **templates/bridge-skill.md**: Workflow F (pedir tempo/feedback do usuário).
- **CLAUDE.md** local atualizado.

## 11. Deixado ao construtor

- Nomes exatos de funções internas, divisão em arquivos (além de `notifier.mjs`), layout e CSS do painel.
- Ordenação e paginação do histórico da central.
- Mensagens de erro e textos de interface (em português).
- Se a simulação multi-time (`tests/docker-simulation.mjs`) ganha um processo Codex.
