---
name: bridge-collab
description: Playbooks for high-quality, fast, token-efficient collaboration between Antigravity and Claude Code sessions across teams, plus global PC hardware scheduling (GPUs, RAM, CPU, Net, Disk) via Nexus Bridge.
---

# Nexus Bridge Collaboration Playbooks

## Workflow A: Cross-Model Adversarial Review Loop (Intra-Team)
1. Register roles: `bridge_status({ role: "architect"|"executor", pair_with: "<id>" })`.
2. Architect delegates with `bridge_task({ op: "create", title, spec, refs })`.
3. Executor claims, locks files (`bridge_lock`), implements, tests, and submits by pointer (`refs`).
4. Architect reviews referenced lines/diff and answers with `bridge_task({ op: "review", verdict: "approved"|"changes_requested", notes })`.

## Workflow B: Parallel Vertical Slices (Intra-Team)
1. Publish interface contract in `bridge_context({ op: "set", key: "contract:<feature>", value })`.
2. Acquire disjoint `bridge_lock` zones (`src/ui/` vs `src/api/`).
3. Sync only when the contract shifts (`CONTRACT_SYNC`).

## Workflow C: Fast Specialist Ping-Pong & Idle Watch
- Quick answer: `bridge_ask({ summary, refs, timeout_sec: 90 })`.
- Long async wait (0 tokens): `node "<bridge>/bin/bridge.mjs" watch --session "<your_session_id>"`.

## Workflow D: Global Hardware Scheduling (GPUs, RAM, CPU, Net, Disk)
1. **Declare profile**: `bridge_resource({ op: "profile", gpu_req: "1_or_2", ram_mb: 8192 })`.
2. **Reserve earliest hole**: `bridge_resource({ op: "reserve", resources: ["gpu:auto", "ram:8GB"], duration_min: 120, reason: "..." })`.
   - Under `1_or_2`, Nexus allocates 2 GPUs if no other team competes, or 1 GPU if another team needs GPU (unless `single_gpu_est_min > 180`).
   - RAM reservations are strictly additive against `reservableMb` to prevent OOM across repos.
3. **Start turn**: `bridge_resource({ op: "activate", reservation_id })` and obey the returned `CUDA_VISIBLE_DEVICES=...`.
4. **Emergency delay**: `bridge_resource({ op: "extend", reservation_id, extra_min: 30 })` — automatically shifts overlapping downstream agent turns and notifies them (blocked if colliding with a User reservation).
5. **Release early**: `bridge_resource({ op: "release", reservation_id })` — wakes the next session in queue automatically (handling multi-GPU partial-then-ready handoffs!).
6. **User Preemption (`USER_PREEMPTION`)**: Checkpoint safely and release immediately. Never kill external PIDs.

## Workflow E: Cross-Team & Open-Team Messaging
- **Cross-Team** (1 specific repo/team): `bridge_send({ scope: "cross-team", target_team: "medlep", type: "QUESTION", summary: "..." })`
- **Open-Team** (all active teams on PC): `bridge_send({ scope: "open-team", type: "STATUS", summary: "..." })`
- **Discover teams**: `bridge_status({ scope: "machine" })`

## Workflow F: Pedir tempo ou feedback do usuário
1. **Reservar o tempo dele**: `bridge_user({ op: "reserve", summary: "Assistir renders/cena3.mp4 e apontar dessincronia de áudio", refs: ["renders/cena3.mp4"], duration_min: 20 })`.
   - O horário respeita a janela de disponibilidade do usuário e a antecedência mínima; ele confirma, nega ou propõe outro horário.
2. **Aguardar a decisão**: `USER_CONFIRMED` / `USER_RESCHEDULED` (novo horário) / `USER_DENIED` / `USER_EXPIRED`. Continue outro trabalho enquanto isso.
3. **No horário** o usuário faz a análise. A resposta chega como `ANSWER`; se ele responder no seu chat, chame `bridge_user({ op: "resolve", notification_id, answer_summary })`.
4. **Perguntas rápidas**: `bridge_user({ op: "ask", summary: "Paleta A ou B?", refs: ["docs/paletas.md"], wait_sec: 120 })`.
