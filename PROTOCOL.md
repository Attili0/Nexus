# Nexus Bridge — Protocolo de Comunicação, Times e Recursos da Máquina

Este documento detalha o protocolo micro-wire, os **3 escopos de mensageria** (`team`, `cross-team`, `open-team`), o **agendador global de hardware (`__machine__`)** inspirado em `horários de uso das gpus.md` e a **prioridade do usuário**.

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

Inspirado diretamente nas 12 regras de `horários de uso das gpus.md`, mas executado via transações ACID em SQLite WAL (eliminando travas por pasta, edições manuais em tabela Markdown e condições de corrida):

| Recurso | Especificador | Modelo | Regra de uso |
| :--- | :--- | :--- | :--- |
| **GPUs** | `gpu:0`, `gpu:1`, `gpu:all`, `gpu:auto` | **Exclusivo por unidade** (`capacity = 1` cada) | *Sem reserva, sem GPU.* Perfil por sessão (`0`/`1`/`2`/`1_or_2`). Em `1_or_2`, aloca 2 GPUs se não houver concorrência, ou 1 GPU se outro time também precisar (exceto se estimativa `> 180 min`). |
| **Memória RAM** | `ram:8GB`, `ram:12288MB` | **Aditivo finito** (não-paralelizável) | Soma de todas as reservas sobrepostas não pode ultrapassar `reservableMb` (padrão: `total - max(2 GB, 15%)`) para evitar OOM. |
| **CPU** | `cpu:8`, `cpu:heavy` | **Aditivo compartilhável** (cores lógicos) | Tarefas leves não precisam de reserva; cargas intensas/longas reservam núcleos (`heavy` = 75%). |
| **Rede** | `net:80`, `net:heavy` | **Compartilhável** (`0–100%`) | Paralelismo natural; reserve apenas downloads/uploads massivos ou durante jogos do usuário. |
| **Disco I/O** | `disk:80`, `disk:heavy` | **Compartilhável** (`0–100%`) | Reserva para rajadas intensas de leitura/escrita. |
| **Mutex nomeado** | `port:5432`, `custom:db` | **Exclusivo** (`capacity = 1`) | Evita colisão de portas e serviços locais entre repositórios. |

## 3. Regras Operacionais Automatizadas

- **Gap-packing (`start_at: "auto"`)**: encontra automaticamente o primeiro intervalo livre que comporte a duração inteira sem atrasar ninguém.
- **Lembretes automáticos (Regras 11 e 12)**: o daemon dispara `RESOURCE_REMINDER` **10 min antes** do início e **30 min antes** do fim (10 min para turnos `< 2h`).
- **Atraso emergencial (`extend`, Regra 6)**: recalcula e empurra em cascata apenas as reservas afetadas preservando ordem e duração, notificando cada sessão com `RESOURCE_DELAYED`. **Bloqueado se invadir uma reserva do USUÁRIO.**
- **Handoff inteligente multi-GPU (`release`, Regra 5)**: ao liberar uma placa, avisa o próximo da fila com `RESOURCE_HANDOFF`. Se o próximo precisar de 2 placas e só 1 liberou, o aviso informa exatamente qual placa ainda falta (`WAIT(gpu:1@...)`).
- **Coleta de reservas abandonadas (`sweep`, Regra 8)**: fase 1 envia `RESOURCE_CHALLENGE` urgente após 15 min de atraso no início ou fim vencido; fase 2 recolhe após 10 min sem resposta **somente se a GPU estiver ociosa** no `nvidia-smi` (tolerando memória da área de trabalho do Windows). **Nunca encerra processos de outra sessão (Regra 9).**
- **Prioridade do Usuário (Regra 10)**: reservas `owner_type: "user"` (presets `gaming`, `exclusive` ou `custom`) têm prioridade máxima — adiam automaticamente turnos `scheduled` de agentes e enviam `USER_PREEMPTION` urgente para turnos `in_use`.

## 4. Micro-Wire & Economia de Tokens

- Formato textual compacto omitindo campos vazios (`REFS`, `BODY`, `ACTION`, `task`, `reply`).
- Offloading automático de corpos `> 1200` chars para `<repo>/.agent-bridge/artifacts/<msg_id>.md` (ignorado no Git via `.git/info/exclude`).
- Superfície MCP enxuta com **8 ferramentas**: `bridge_status`, `bridge_send`, `bridge_ask`, `bridge_inbox`, `bridge_task`, `bridge_lock`, `bridge_context` e `bridge_resource`.
- Entrega reativa tri-modal: hooks *fast-path* (`<20ms`), *long-polling* / `notifications/claude/channel`, e `bridge watch` via sistema de arquivos (zero tokens em idle e sem necessidade de rede no sandbox).
