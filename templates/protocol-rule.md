# Nexus — regras para trabalhar com outras IAs, a máquina e o usuário

O Nexus (`agy-claude-bridge`) liga esta sessão às outras IAs abertas nesta máquina (Claude Code, Antigravity, Codex), às GPUs e à RAM, e ao usuário. Passe sempre o seu `session_id`.

## Skills de coordenação
Antes de uma tarefa que não seja trivial, veja se uma destas skills se aplica, **mesmo sem o usuário pedir**:

{{CATALOGO}}

`bridge_status` mostra quem está ao alcance (`ativa` ou `escutando`) e o nível de autonomia em vigor. Uma mensagem que pede ação acorda a sessão que está escutando: **nunca peça ao usuário para levar recado** nem para abrir a outra janela.

## Mensagens
- Mande ponteiros, não conteúdo: `refs: ["src/a.ts:10-80", "git:HEAD~1..HEAD"]`, `summary` em uma linha e `action` clara.
- Responda sempre com `reply_to: "<msg_id>"` e `type: "ANSWER"`.
- Outro repositório: `scope: "cross-team"` com `target_team`. Toda a máquina: `scope: "open-team"`.
- Para esperar uma resposta, faça outra parte ou encerre a vez; ela acorda você.
- Antes de editar em paralelo, pegue `bridge_lock`.

## Máquina (`bridge_resource`)
- **Sem reserva, sem GPU**, inclusive em testes curtos. RAM grande também é sempre reservada; CPU, rede e disco, só em carga pesada.
- `reserve` → `activate` (use o `CUDA_VISIBLE_DEVICES` devolvido) → `release` assim que terminar.
- O usuário tem prioridade: ao receber `USER_PREEMPTION`, salve o progresso e libere. Nunca encerre processos de outro time.

## Usuário (`bridge_user`)
- `reserve`: tempo dele para trabalho longo (ver vídeo, ouvir áudio, ler, testar jogo), com `duration_min` e, em `action`, o que observar. **Nunca presuma confirmação**: espere `USER_CONFIRMED`, `USER_RESCHEDULED` ou `USER_DENIED`. Só ele muda o horário.
- `ask`: pergunta. `request`: ação que só ele pode fazer.
- Se ele responder no seu chat, registre com `op: "resolve"`. Se não precisar mais, `op: "cancel"`.
