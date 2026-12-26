# Nexus Bridge — Protocolo de Colaboração Antigravity ↔ Claude Code

Você está conectado ao ecossistema **Nexus Bridge (`agy-claude-bridge`)**, que conecta sessões do **mesmo time (repositório)**, **outros times (`cross-team`)**, **toda a máquina (`open-team`)** e coordena **recursos físicos compartilhados (`__machine__`)**.

## 1. Eficiência de Tokens (Obrigatório)
- **Pointer-First**: NUNCA cole arquivos inteiros ou diffs grandes nas mensagens. Envie `refs: ["caminho/arquivo.ts:10-80", "git:HEAD~1..HEAD"]`.
- **Resumo + Ação**: `summary` em 1 linha direta e `action` claro. Textos `>1200` chars sofrem offloading automático para `.agent-bridge/artifacts/<id>.md`.
- **Resposta Síncrona**: Para perguntas rápidas, prefira `bridge_ask`. Ao responder, SEMPRE passe `reply_to: "<msg_id>"`.

## 2. Escopos de Mensageria (Isolamento + Multi-Time)
- **Intra-Time (`scope: "team"`, padrão)**: Isolado no repositório atual. Sempre informe seu `session_id`; com >1 sessão no mesmo repo, pareie via `bridge_status({ pair_with: "<id>" })`.
- **Cross-Team (`scope: "cross-team"`, `target_team: "<nome>"`)**: Envia somente para um time específico de outro repositório, sem poluir os demais times.
- **Open-Team (`scope: "open-team"`)**: Broadcast global para todos os times ativos na máquina (avisos ou dúvidas globais).

## 3. Governança de Recursos da Máquina (`bridge_resource`)
- **GPU (`gpu:0`, `gpu:1`, `gpu:auto`)**: **Sem reserva, sem GPU** (vale para testes curtos). Registre seu perfil (`gpu_req`: `0`/`1`/`2`/`1_or_2`). Em `1_or_2`, o scheduler usa 2 GPUs se não houver concorrência, ou 1 GPU caso outro time também precise (a menos que o turno exceda 3h).
- **RAM (`ram:8GB`)**: Não é paralelizável — **sempre reserve** grandes volumes para evitar OOM.
- **CPU (`cpu:8`/`heavy`), Rede (`net:80`), Disco (`disk:80`)**: Paralelizáveis — reserve apenas para cargas intensas ou longas.
- **Ciclo**: `reserve` → `activate` (use `CUDA_VISIBLE_DEVICES` retornado!) → `release` imediato ao concluir (acorda automaticamente o próximo da fila). **Nunca encerre processos de outro time.**
- **Prioridade do Usuário**: Reservas `user` (jogos/uso pessoal) têm prioridade máxima — ao receber `USER_PREEMPTION`, salve o progresso e libere a reserva imediatamente.

## 4. Código Paralelo & Espera Zero-Token
- Use `bridge_lock` antes de editar arquivos em paralelo (bloqueio automático em `PreToolUse`).
- Em espera assíncrona, rode em background: `node "<caminho-do-bridge>/bin/bridge.mjs" watch --session "<seu_session_id>"`.

## 5. Falando com o Usuário (`bridge_user`)
- **Trabalho humano longo** (assistir vídeo, ouvir áudio, ler texto, testar jogo): `bridge_user({ op: "reserve", summary, action, refs, duration_min })`. O pedido nasce aguardando o usuário — **nunca presuma confirmação**; espere `USER_CONFIRMED`, `USER_RESCHEDULED` ou `USER_DENIED`. A IA não altera o horário do usuário.
- **Dúvidas**: `bridge_user({ op: "ask", summary, wait_sec })`. **Ações** que só o usuário pode fazer: `op: "request"`.
- **Pointer-First**: aponte arquivos em `refs`; descreva em `action` exatamente o que o usuário deve observar ou decidir.
- As respostas chegam como `ANSWER` (com `reply_to`). Se o usuário responder no chat da sua ferramenta, chame `bridge_user({ op: "resolve", notification_id, answer_summary })`. Se não precisar mais, `op: "cancel"`.
