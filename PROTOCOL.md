# Nexus Bridge — Protocolo de Comunicação, Times e Recursos da Máquina

Este documento detalha o protocolo micro-wire, os **3 escopos de mensageria** (`team`, `cross-team`, `open-team`), o **agendador global de hardware (`__machine__`)**, a **prioridade do usuário**, o **usuário como recurso**, a **central de notificações** e a **coordenação entre sessões** (escuta, presença e tarefas). Engines suportadas: Antigravity (`agy-*`), Claude Code (`cc-*`), Codex (`cdx-*`) e CLI.

## 1. Escopos de Mensageria

| Escopo | Alvo | Uso típico |
| :--- | :--- | :--- |
| **`team`** (padrão) | Somente sessões do mesmo repositório (`repo_key`). | Pair programming Antigravity ↔ Claude Code, revisão de código, `bridge_task`. |
| **`cross-team`** | **Um único time específico** (`target_team: "medlep"` ou `to: "team:medlep"` ou `to: "team:medlep/architect"`). | Negociar troca de GPU ou tirar dúvida pontual com outro projeto sem gerar ruído nos demais. |
| **`open-team`** | **Todos os times ativos na máquina** (`scope: "open-team"`). | Avisos globais, manutenção, alertas térmicos ou perguntas para todas as equipes. |

No formato micro-wire, mensagens fora do próprio time exibem explicitamente o escopo e o time de origem:
```text
[BRIDGE #m_0091 from:cc-qwen1@qwen4-audio(claude/executor) type:QUESTION scope:CROSS-TEAM pri:high]
SUMMARY: Vão liberar a GPU 2 no horário?
```

## 2. Modelos de Concorrência por Recurso (`__machine__`)

Executado via transações ACID em SQLite WAL, sem travas por pasta nem condições de corrida:

| Recurso | Especificador | Modelo | Regra de uso |
| :--- | :--- | :--- | :--- |
| **GPUs** | `gpu:0`, `gpu:1`, `gpu:all`, `gpu:auto` | **Exclusivo por unidade** (`capacity = 1` cada) | *Sem reserva, sem GPU.* Perfil por sessão (`0`/`1`/`2`/`1_or_2`). Em `1_or_2`, aloca 2 GPUs se não houver concorrência, ou 1 GPU se outro time também precisar (exceto se estimativa `> 180 min`). |
| **Memória RAM** | `ram:8GB`, `ram:12288MB` | **Aditivo finito** (não-paralelizável) | Soma de todas as reservas sobrepostas não pode ultrapassar `reservableMb` (padrão: `total - max(2 GB, 15%)`) para evitar OOM. |
| **CPU** | `cpu:8`, `cpu:heavy` | **Aditivo compartilhável** (cores lógicos) | Tarefas leves não precisam de reserva; cargas intensas/longas reservam núcleos (`heavy` = 75%). |
| **Rede** | `net:80`, `net:heavy` | **Compartilhável** (`0–100%`) | Paralelismo natural; reserve apenas downloads/uploads massivos ou durante jogos do usuário. |
| **Disco I/O** | `disk:80`, `disk:heavy` | **Compartilhável** (`0–100%`) | Reserva para rajadas intensas de leitura/escrita. |
| **Mutex nomeado** | `port:5432`, `custom:db` | **Exclusivo** (`capacity = 1`) | Evita colisão de portas e serviços locais entre repositórios. |
| **Usuário** | `user` | **Exclusivo** (`capacity = 1`) | O tempo de atenção do usuário. Só por `bridge_user({ op: "reserve" })`; nasce `pending_user` e depende da decisão do usuário (seção 5). |

## 3. Regras Operacionais Automatizadas

- **Gap-packing (`start_at: "auto"`)**: encontra automaticamente o primeiro intervalo livre que comporte a duração inteira sem atrasar ninguém.
- **Lembretes automáticos**: o daemon dispara `RESOURCE_REMINDER` **10 min antes** do início e **30 min antes** do fim (10 min para turnos `< 2h`).
- **Atraso emergencial (`extend`)**: recalcula e empurra em cascata apenas as reservas afetadas preservando ordem e duração, notificando cada sessão com `RESOURCE_DELAYED`. **Bloqueado se invadir uma reserva do USUÁRIO.**
- **Handoff inteligente multi-GPU (`release`)**: ao liberar uma placa, avisa o próximo da fila com `RESOURCE_HANDOFF`. Se o próximo precisar de 2 placas e só 1 liberou, o aviso informa exatamente qual placa ainda falta (`WAIT(gpu:1@...)`).
- **Coleta de reservas abandonadas (`sweep`)**: fase 1 envia `RESOURCE_CHALLENGE` urgente após 15 min de atraso no início ou fim vencido; fase 2 recolhe após 10 min sem resposta **somente se a GPU estiver ociosa** no `nvidia-smi` (tolerando memória da área de trabalho do Windows). **Nunca encerra processos de outra sessão.**
- **Prioridade do Usuário**: reservas `owner_type: "user"` (presets `gaming`, `exclusive` ou `custom`) têm prioridade máxima — adiam automaticamente turnos `scheduled` de agentes e enviam `USER_PREEMPTION` urgente para turnos `in_use`.

## 4. Micro-Wire & Economia de Tokens

- Formato textual compacto omitindo campos vazios (`REFS`, `BODY`, `ACTION`, `task`, `reply`).
- Offloading automático de corpos `> 1200` chars para `<repo>/.agent-bridge/artifacts/<msg_id>.md` (ignorado no Git via `.git/info/exclude`).
- Superfície MCP enxuta com **9 ferramentas**: `bridge_status`, `bridge_send`, `bridge_ask`, `bridge_inbox`, `bridge_task`, `bridge_lock`, `bridge_context`, `bridge_resource` e `bridge_user`.
- Entrega reativa tri-modal: hooks *fast-path* (`<20ms`), *long-polling* / `notifications/claude/channel`, e `bridge watch` via sistema de arquivos (zero tokens em idle e sem necessidade de rede no sandbox).

## 5. Usuário como Recurso (`bridge_user`)

```
pending_user ──confirmar──► scheduled ──início──► in_use ──resposta/fim──► completed
     │  └─propor horário──► scheduled (no novo horário)
     ├──negar──► denied
     └──início passa sem resposta──► expired
scheduled/in_use ──usuário remarca──► scheduled (novo horário)
scheduled/in_use ──usuário ou IA cancela──► cancelled
```

- `pending_user` segura o slot do recurso `user` (não segura hardware).
- Pedidos de IA respeitam a janela diária (padrão `09:00–22:00`), a antecedência mínima (padrão `15` min) e o "não perturbe"; um `start_at` que viole as regras é ajustado ao próximo slot válido. Janelas que cruzam a meia-noite são contínuas. Duração maior que a janela → `USER_WINDOW_TOO_SHORT`.
- Propor outro horário já confirma (`USER_RESCHEDULED`). `scheduled → in_use` é automático no horário. Se o fim passar sem resposta: `completed` + `USER_TIMEOUT`, e o item continua respondível.
- A IA não usa `activate`/`extend`/`release` em reservas com `user` (`USER_RESOURCE_READONLY`); `sweep` e lembretes de abandono as ignoram; cascatas de outras IAs as tratam como obstáculos fixos. Uma reserva prioritária do usuário que empurre uma reserva de atenção devolve-a para `pending_user`.
- Perguntas (`op: "ask"`) e pedidos (`op: "request"`) criam itens na central; a resposta chega como `ANSWER` com `reply_to` igual ao id da mensagem de origem. Se o usuário responder no chat da ferramenta: `bridge_user({ op: "resolve", notification_id, answer_summary })`.

### Tipos de mensagem do fluxo do usuário

| Tipo | Quando |
| :--- | :--- |
| `USER_REQUEST` | Mensagem de origem enviada ao pseudo-remetente `user-owner` (reserva, pergunta ou pedido). |
| `USER_CONFIRMED` | O usuário confirmou a reserva. |
| `USER_RESCHEDULED` | O usuário propôs/remarcou outro horário (já confirmado). |
| `USER_DENIED` | O usuário negou (com motivo opcional). |
| `USER_EXPIRED` | O início passou sem resposta ao pedido. |
| `USER_TIMEOUT` | A reserva terminou sem o usuário registrar conclusão. |
| `ANSWER` | Resposta do usuário (texto), com `reply_to`. |

## 6. Central de Notificações

- Tabela própria `notifications` (estado `pending`, `confirmed`, `answered`, `done`, `denied`, `dismissed`, `expired`), separada das mensagens.
- **Regras** (`user_settings.notification_rules`): uma mensagem entre IAs vira alerta quando casa com tipos, prioridade mínima, times (origem ou destino) e escopos de alguma regra ativa. Padrão: `BLOCKER` e prioridade `urgent`. Uma única notificação por envio, mesmo em broadcast.
- **Não perturbe** (`quiet_hours`, padrão desligado `23:00–08:00`): suprime avisos e bloqueia pedidos de IA no intervalo.
- **Aviso nativo**: feito pelo navegador (Notification API) a partir do painel aberto; no máximo um a cada 5 s, agregando. `os_notified_at` marca o que já foi anunciado (`POST /api/ui/notifications/mark-notified`). O broker não abre processos para notificar.
- **Endpoints**: `GET /api/notifications?status=pending|all` (inclui `to_notify` e `quiet_now`), `GET /api/notification-settings`, e com CSRF: `POST /api/ui/notifications/respond`, `POST /api/ui/notifications/mark-notified`, `POST /api/ui/notification-settings`. Eventos SSE `notification` passam para todos os clientes.

## 7. Escuta, Presença e Freio

- Cada sessão tem `.agent-bridge/signals/<id>.state.json`: `state` (`active`, `listening`, `idle`), `token` (a escuta mais nova substitui a anterior), `wakes` e `braked`.
- **Presença**: `ativa` (houve atividade nos últimos 10 min), `escutando` (a escuta renovou o estado nos últimos 45 s) ou `fora`.
- Só **mensagens que pedem ação** acordam: os `WAKE_TYPES` de `src/protocol.mjs`, qualquer mensagem com `action` preenchido e qualquer resposta (`reply_to`) a algo que a própria sessão enviou. `ACK` não acorda pelo `action` nem por ser resposta. As demais esperam a próxima atividade. Cada mensagem é entregue uma vez, mesmo com dois processos lendo ao mesmo tempo.
- **Como acorda**: Claude Code, hook `Stop`/`SessionStart` com `asyncRewake`, código 2 e texto em stderr; Codex, `Stop` com `{"decision":"block","reason":…}`; Antigravity, `Stop` com `{"decision":"continue","reason":…}`.
- A escuta termina se a sessão fechar (`SessionEnd`, ou o processo pai ou o leitor da saída deixar de existir), se outra escuta a substituir, se for desligada nas configurações ou após 24 h.
- **Freio** (`wake_limit`, padrão 10, de 1 a 100): atingido o limite, a sessão não acorda mais, a mensagem fica na caixa e a central recebe um alerta. Uma mensagem do usuário à sessão zera a contagem.
- Configurações: `listen.{claude,codex,antigravity}`, `wake_limit`, `autonomy` (`por_tamanho`, `livre`, `sempre_perguntar`) e `script_author` (`perguntar`, `claude`, `codex`, `antigravity`).

## 8. Tarefas entre IAs

- Com `assign_to`, só a destinatária assume (`TASK_RESERVED` para as outras) e só ela entrega (`TASK_NOT_OWNER`). Uma destinatária que não existe é recusada na criação.
- `cancel` encerra uma tarefa e avisa quem estava com ela; tarefa cancelada não aceita novas transições.
- Se o aviso não puder ser entregue, a tarefa é criada e a resposta traz `AVISO: ninguém foi avisado`.
- Tarefa delegada e não assumida em 5 minutos: o daemon manda um `TASK_UPDATE` a quem criou, uma vez. Quem criou cancela e segue sozinho; o Nexus não cancela por conta própria.
- O cancelamento chega à dona como `TASK_UPDATE`, que acorda a sessão e não vira alerta para o usuário.
