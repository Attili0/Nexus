# Usuário como recurso, Central de Notificações e Codex — Plano de Implementação

> **Revisão 2026-12-25:** a Task 6 trocou o toast via PowerShell por `planBrowserNotifications` (função pura embutida no painel); o daemon não abre processos. Ver spec 8.3.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Permitir que IAs reservem o tempo do usuário (com confirmação dele), façam perguntas e pedidos por uma central de notificações com aviso nativo do SO, e adicionar o Codex como terceira ferramenta integrada.

**Architecture:** Abordagem híbrida (C): o recurso `user` (capacidade 1) entra no agendador existente com o novo estado `pending_user`; notificações ganham tabela própria com estado; respostas do usuário viajam como mensagens `ANSWER` comuns com `reply_to`. A lógica do usuário fica em `src/user-center.mjs` (funções que recebem o `BridgeStore`); o aviso nativo em `src/notifier.mjs`, disparado só pelo daemon. Codex reutiliza o handler de hooks "estilo Claude".

**Tech Stack:** Node.js ≥ 22.5, ES modules `.mjs`, `node:sqlite`, `node:http`, `node:child_process`, `node:test`. Sem dependências.

**Spec:** `docs/superpowers/specs/2026-12-25-usuario-recurso-notificacoes-codex-design.md`

## Global Constraints

- Node.js ≥ 22.5; somente módulos nativos — nenhuma dependência de runtime nova.
- Windows é a plataforma principal; Linux (Docker `node:24-alpine`) deve continuar passando.
- Hooks: fast-path por arquivo de sinal, falha aberta, sem abrir SQLite quando nada pendente.
- Migração aditiva: `CREATE TABLE IF NOT EXISTS` + `ensureColumn` em `_migrateLegacySchema`.
- Mutações do painel: CSRF (`x-ui-csrf`) + origem localhost (`verifyUiMutation`).
- Textos de interface e docs em português; identificadores e strings de código em inglês.
- Disponibilidade padrão `09:00–22:00`, antecedência mínima `15` min, `quiet_hours` padrão desligado `23:00–08:00`.
- Lembrete ao usuário 10 min antes do início de reserva confirmada.
- Aviso nativo **pelo navegador** (Notification API no painel): no máximo 1 a cada 5 s, agregando ("3 novas notificações"). **Nenhum processo externo é aberto para notificar** (revisão: o PowerShell escondido foi bloqueado pelo antivírus).
- Nenhum fluxo encerra processos.
- `npm test` passa ao fim de cada tarefa.

## Review Focus

1. **Janelas que cruzam a meia-noite** (`availability` 20:00–02:00, `quiet_hours` 23:00–08:00): devem ser tratadas como contínuas, não vazias. → teste na Tarefa 2.
2. **Resposta a item já fechado** (clique duplo, aba antiga): erro `NOTIFICATION_CLOSED`, sem mensagem duplicada à IA. → teste na Tarefa 4.
3. **Texto do toast com aspas, `$(`, crases, quebras de linha e acentos**: não pode executar nada no PowerShell nem quebrar o toast. → teste na Tarefa 6.
4. **Duração maior que a janela diária** (ex.: 14 h numa janela de 13 h): erro claro `USER_WINDOW_TOO_SHORT`, sem laço infinito. → teste na Tarefa 2.
5. **Banco criado pela versão anterior** (sem as tabelas novas): abre e migra sem erro, dados preservados. → teste na Tarefa 3.

---

## Mapa de arquivos

| Arquivo | Ação | Responsabilidade |
|---|---|---|
| `src/resources.mjs` | modificar | recurso `user`, janelas diárias, `findEarliestUserSlot`, `pending_user` como ocupação |
| `src/store.mjs` | modificar | tabelas `notifications`/`user_settings`, wrappers, guardas de `bridge_resource`, gancho de regras em `sendMessage` |
| `src/user-center.mjs` | **criar** | fluxo do usuário: pedidos, respostas, transições temporizadas, regras de notificação |
| `src/notifier.mjs` | **criar** | comando de toast por plataforma + despachante com limitação |
| `src/protocol.mjs` | modificar | novos tipos de mensagem |
| `src/daemon.mjs` | modificar | ações RPC, endpoints, SSE `notification`, ticker, correção do send-message |
| `src/mcp-server.mjs` | modificar | ferramenta `bridge_user`, engine `codex`, `AMBIGUOUS_SESSION` |
| `src/hooks.mjs` | modificar | handler estilo Claude parametrizado; Codex (`apply_patch`, `stop_hook_active`) |
| `src/installer.mjs` | modificar | install/uninstall/doctor do Codex |
| `src/dashboard.mjs` | modificar | aba Notificações, sino, raia USUÁRIO, configurações |
| `bin/bridge.mjs` | modificar | comandos `notifications` e `respond` |
| `tests/user-resource.test.mjs` | **criar** | Tarefas 2, 4, 5 |
| `tests/notifications.test.mjs` | **criar** | Tarefas 3, 6, 7, 8, 9 |
| `tests/codex.test.mjs` | **criar** | Tarefas 11–13 |
| `package.json`, `README.md`, `PROTOCOL.md`, `templates/*.md`, `.gitignore` | modificar | testes e documentação |

Helper comum dos testes novos (copiar no topo de cada arquivo de teste novo):

```js
const SIM_CAPS = { gpuCount: 2, gpuIds: ['gpu:0', 'gpu:1'], ramTotalMb: 32768, ramReservableMb: 16384, cpuCores: 16, netCapacityPct: 100, diskCapacityPct: 100 };
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(); // hora LOCAL, dezembro/2026
function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-user-'));
  const repo = path.join(dir, 'medlep');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const store = new BridgeStore(path.join(dir, 'bridge.db'));
  const agent = store.registerSession({ sessionId: 'cc-agent001', engine: 'claude', repoPath: repo });
  return { dir, repo, store, agent };
}
```

---

### Task 1: Remover menções ao documento antigo

**Files:**
- Modify: `.gitignore`, `PROTOCOL.md`, `src/resources.mjs`, `src/store.mjs`, `src/daemon.mjs`, `src/mcp-server.mjs`, `tests/resources-multiteam.test.mjs`, `CLAUDE.md` (local, ignorado)

**Interfaces:** nenhuma.

- [ ] **Step 1: Listar ocorrências**

Run: `grep -rniE "gpus\.md|Regras? [0-9]|Rules? [0-9]" --include=*.mjs --include=*.md --include=.gitignore .`
Expected: ocorrências nos arquivos listados acima.

- [ ] **Step 2: Reescrever cada ocorrência pelo nome do comportamento**

Remover a linha do `.gitignore`. Em `PROTOCOL.md`, a introdução e a seção 2 descrevem os modelos sem "inspirado em"; rótulos viram: Regra 5 → *handoff*, Regra 6 → *extensão em cascata*, Regra 8 → *coleta de reservas abandonadas*, Regra 9 → *nunca encerrar processos*, Regra 10 → *prioridade do usuário*, Regras 11/12 → *lembretes*. A `description` de `bridge_resource` vira: `'Coordinate shared machine hardware (GPUs, RAM, CPU, Net, Disk) across all teams with elastic 1_or_2 GPU scheduling, gap-packing, cascading extend, abandoned-reservation sweep, and live telemetry.'`

- [ ] **Step 3: Verificar**

Run: `grep -rniE "gpus\.md|Regras? [0-9]|Rules? [0-9]" --include=*.mjs --include=*.md --include=.gitignore . ; npm test`
Expected: grep sem saída; `pass 14`, `fail 0`.

- [ ] **Step 4: Commit**

```bash
git add .gitignore PROTOCOL.md src/resources.mjs src/store.mjs src/daemon.mjs src/mcp-server.mjs tests/resources-multiteam.test.mjs
git commit -m "docs: remove referências ao documento antigo de agendamento de GPUs"
```

---

### Task 2: Recurso `user` e busca de horário respeitando a janela

**Files:**
- Modify: `src/resources.mjs`
- Create: `tests/user-resource.test.mjs`
- Modify: `package.json` (adicionar `tests/user-resource.test.mjs` ao script `test`)

**Interfaces:**
- Produces:
  - `ACTIVE_RESERVATION_STATUSES = ['scheduled', 'in_use', 'pending_user']` (exportado; usado por `checkWindowCapacity`, `findEarliestSlot`, `computeCascadeShifts`).
  - `parseResourceSpecs` aceita `"user"` → `{ resource: 'user', kind: 'user', amount: 1, capacity: 1, unit: 'slot' }`; `getResourceCapacity('user') === 1`.
  - `buildUserPresetRequests('gaming'|'exclusive', caps)` inclui o pedido `user`.
  - `reservationHoldsUser(reservation) -> boolean`
  - `parseClockHHMM(str: "HH:MM") -> number` (minutos do dia, lança `INVALID_CLOCK`)
  - `isWithinDailyWindow(ms: number, window: {from, to}) -> boolean` (janela que cruza meia-noite quando `from > to`; `from === to` = dia inteiro)
  - `findEarliestUserSlot({ earliestStartMs, durationMs, existingReservations, availability, quietHours, minLeadMin, nowMs, ignoreId = null }) -> { startAt, endAt, adjusted }` — o intervalo inteiro cabe em `availability`, não toca `quietHours` (se `enabled`), começa ≥ `nowMs + minLeadMin`, e não conflita com reservas ativas que contenham `user`. `adjusted = startAt !== earliestStartMs`. Lança `USER_WINDOW_TOO_SHORT` se `durationMs` excede o comprimento da janela; `USER_NO_SLOT` se nada em 14 dias.

- [ ] **Step 1: Escrever os testes**

```js
test('recurso user tem capacidade 1 e entra nos presets do usuário', () => {
  const { fixed } = parseResourceSpecs(['user'], SIM_CAPS);
  assert.deepEqual(fixed[0], { resource: 'user', kind: 'user', amount: 1, capacity: 1, unit: 'slot' });
  assert.ok(buildUserPresetRequests('gaming', SIM_CAPS).some((r) => r.resource === 'user'));
  assert.ok(buildUserPresetRequests('exclusive', SIM_CAPS).some((r) => r.resource === 'user'));
});

test('janela diária, inclusive cruzando a meia-noite', () => {
  assert.equal(isWithinDailyWindow(at(26, 10), { from: '09:00', to: '22:00' }), true);
  assert.equal(isWithinDailyWindow(at(26, 23), { from: '09:00', to: '22:00' }), false);
  assert.equal(isWithinDailyWindow(at(26, 1), { from: '20:00', to: '02:00' }), true);
  assert.equal(isWithinDailyWindow(at(26, 12), { from: '20:00', to: '02:00' }), false);
});

const base = { availability: { from: '09:00', to: '22:00' }, quietHours: { enabled: false, from: '23:00', to: '08:00' }, minLeadMin: 15 };

test('findEarliestUserSlot respeita antecedência, janela e ocupação', () => {
  const now = at(26, 10);
  const s1 = findEarliestUserSlot({ ...base, earliestStartMs: now, durationMs: 45 * 60000, existingReservations: [], nowMs: now });
  assert.equal(s1.startAt, at(26, 10, 15));
  assert.equal(s1.adjusted, true);
  const s2 = findEarliestUserSlot({ ...base, earliestStartMs: at(26, 21, 30), durationMs: 60 * 60000, existingReservations: [], nowMs: now });
  assert.equal(s2.startAt, at(27, 9)); // não cabe antes das 22:00 → dia seguinte
  const busy = [{ id: 'x', status: 'pending_user', start_at: at(26, 10, 15), end_at: at(26, 11), resources_json: JSON.stringify([{ resource: 'user', amount: 1 }]) }];
  const s3 = findEarliestUserSlot({ ...base, earliestStartMs: now, durationMs: 30 * 60000, existingReservations: busy, nowMs: now });
  assert.equal(s3.startAt, at(26, 11));
});

test('findEarliestUserSlot rejeita duração maior que a janela', () => {
  assert.throws(() => findEarliestUserSlot({ ...base, earliestStartMs: at(26, 10), durationMs: 14 * 3600000, existingReservations: [], nowMs: at(26, 10) }), /USER_WINDOW_TOO_SHORT/);
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `node --test tests/user-resource.test.mjs`
Expected: FAIL (`findEarliestUserSlot`/`isWithinDailyWindow` não exportados).

- [ ] **Step 3: Implementar em `src/resources.mjs`**

Candidatos de início: `max(earliestStartMs, nowMs + minLead)`, cada `end_at` de reserva com `user`, e cada abertura diária da janela (`from`) dos próximos 14 dias; testar em ordem crescente. Trocar os filtros `status === 'scheduled' || status === 'in_use'` por `ACTIVE_RESERVATION_STATUSES.includes(status)`.

- [ ] **Step 4: Rodar**

Run: `npm test`
Expected: todos passam.

- [ ] **Step 5: Commit**

```bash
git add src/resources.mjs tests/user-resource.test.mjs package.json
git commit -m "feat: recurso user e busca de horário dentro da janela de disponibilidade"
```

---

### Task 3: Tabelas `notifications` e `user_settings`

**Files:**
- Modify: `src/store.mjs`
- Create: `tests/notifications.test.mjs` (adicionar ao `package.json`)

**Interfaces:**
- Produces (métodos de `BridgeStore`):
  - Schema `notifications` com as colunas da seção 8.1 do spec; índice `(status, created_at DESC)`.
  - Schema `user_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`.
  - `DEFAULT_USER_SETTINGS` exportado:
    ```js
    { availability: { from: '09:00', to: '22:00' }, min_lead_min: 15,
      quiet_hours: { enabled: false, from: '23:00', to: '08:00' },
      notification_rules: [
        { id: 'default-blocker', enabled: true, types: ['BLOCKER'], min_priority: null, teams: [], scopes: [], os_notify: true },
        { id: 'default-urgent', enabled: true, types: [], min_priority: 'urgent', teams: [], scopes: [], os_notify: true } ] }
    ```
  - `getUserSettings() -> settings` (padrões mesclados com o salvo)
  - `setUserSettings(patch) -> settings` (valida `HH:MM` via `parseClockHHMM`, `min_lead_min` 0–1440; lança `INVALID_SETTINGS`)
  - `insertNotification(fields) -> notification` (gera `n_xxxx`, `status: 'pending'`)
  - `updateNotification(id, fields) -> notification`
  - `getNotification(id) -> notification|null`
  - `listNotifications({ status = 'pending' | 'all', sessionId = null, limit = 100 }) -> notification[]` (`refs` já parseado)
  - `listOsPendingNotifications() -> notification[]` (`os_notified_at IS NULL`)
  - `markOsNotified(ids: string[], ts: number) -> void`
  - `listReservations({ activeOnly })` passa a usar `ACTIVE_RESERVATION_STATUSES`.

- [ ] **Step 1: Escrever os testes**

```js
test('configurações do usuário têm padrões e validam horário', () => {
  const { store } = makeEnv();
  assert.deepEqual(store.getUserSettings().availability, { from: '09:00', to: '22:00' });
  assert.equal(store.getUserSettings().min_lead_min, 15);
  store.setUserSettings({ availability: { from: '08:30', to: '21:00' } });
  assert.equal(store.getUserSettings().availability.from, '08:30');
  assert.throws(() => store.setUserSettings({ availability: { from: '25:00', to: '21:00' } }), /INVALID_SETTINGS/);
});

test('notificações persistem estado e fila do aviso nativo', () => {
  const { store } = makeEnv();
  const n = store.insertNotification({ kind: 'question', from_session: 'cc-agent001', summary: 'Qual paleta?', priority: 'normal', refs: ['a.md:1-5'] });
  assert.match(n.id, /^n_/);
  assert.equal(store.listNotifications({ status: 'pending' }).length, 1);
  assert.deepEqual(store.listOsPendingNotifications().map((x) => x.id), [n.id]);
  store.markOsNotified([n.id], 123);
  assert.equal(store.listOsPendingNotifications().length, 0);
});

test('banco da versão anterior abre e ganha as tabelas novas', () => {
  const { dir, store } = makeEnv();
  store.db.exec('DROP TABLE notifications; DROP TABLE user_settings;');
  store.close();
  const reopened = new BridgeStore(path.join(dir, 'bridge.db'));
  assert.equal(reopened.getSession('cc-agent001').engine, 'claude');
  assert.equal(reopened.listNotifications({ status: 'all' }).length, 0);
});
```

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/notifications.test.mjs` · Expected: FAIL (`getUserSettings is not a function`).
- [ ] **Step 3: Implementar em `src/store.mjs`** (schema no bloco `SCHEMA`; métodos novos agrupados sob um cabeçalho `// User center storage`).
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Commit** — `git add src/store.mjs tests/notifications.test.mjs package.json && git commit -m "feat: tabelas de notificações e configurações do usuário"`

---

### Task 4: Pedidos da IA e respostas do usuário

**Files:**
- Create: `src/user-center.mjs`
- Modify: `src/protocol.mjs`, `src/store.mjs`
- Test: `tests/user-resource.test.mjs`

**Interfaces:**
- Consumes: Tarefas 2 e 3; `store.sendMessage`, `store.reserveResources` (padrão de insert), `checkWindowCapacity`.
- Produces:
  - `MSG_TYPES` ganha `USER_REQUEST`, `USER_CONFIRMED`, `USER_DENIED`, `USER_RESCHEDULED`, `USER_EXPIRED`, `USER_TIMEOUT`.
  - `USER_SESSION_ID = 'user-owner'` (exportado de `user-center.mjs`).
  - `requestUserReservation(store, { sessionId, summary, action = '', refs = [], body = '', durationMin, startAt = 'auto', priority = 'normal', nowMs = Date.now() }) -> { reservation, notification, origin_msg_id, adjusted }` — reserva `owner_type: 'agent'`, `resources_json: [user]`, `status: 'pending_user'`; horário via `findEarliestUserSlot` com as configurações do usuário; notificação `kind: 'reservation_request'`.
  - `askUser(store, { sessionId, kind: 'question' | 'request', summary, action = '', refs = [], body = '', priority = 'normal', nowMs }) -> { notification, origin_msg_id }`
  - Toda criação insere uma mensagem `type: 'USER_REQUEST'` com `to_session = 'user-owner'` (entregue de imediato, `delivered_at = now`), cujo id vira `origin_msg_id`. Corpo > 1200 chars → offload como nas mensagens (`preparePayload`).
  - `respondToNotification(store, { id, action, text = '', startAt = null, durationMin = null, nowMs = Date.now() }) -> { notification, reservation, messages }`, com `action` ∈:
    - `confirm` → reserva `scheduled`, notificação `confirmed`, msg `USER_CONFIRMED`
    - `deny` → reserva `denied`, notificação `denied`, msg `USER_DENIED` (com `text`)
    - `startAt` aceita tudo que `parseTimeInput` aceita (ms, `"DD/MM HH:MM"`, `"+2h"`, ISO); `durationMin` nulo mantém a duração atual.
    - `reschedule` → valida só a capacidade do `user` (sem janela/antecedência), reserva `scheduled` no novo horário, notificação `confirmed`, msg `USER_RESCHEDULED`; válido em `pending_user`, `scheduled`, `in_use`
    - `cancel` → reserva `cancelled`, notificação `dismissed`, msg `USER_DENIED` com o resumo "cancelada pelo usuário"
    - `answer` (question) / `done` (request ou reserva) → notificação `answered`/`done`, `response_text`, msg `ANSWER` com `reply_to = origin_msg_id`; reserva associada → `completed`
    - `dismiss` → notificação `dismissed` (sem mensagem)
    - Toda mensagem sai de `user-owner` para `from_session` (mesmo padrão de `_notifyReservationEvent`).
    - Ação incompatível com o estado → `NOTIFICATION_CLOSED` (já fechada) ou `INVALID_ACTION`.
    - `answer`/`done` continuam aceitos depois de `USER_TIMEOUT` (spec 7.2).
  - `resolveNotification(store, { sessionId, notificationId, answerSummary, nowMs }) -> notification` (só o dono; `answered`/`done`; reserva → `completed`)
  - `cancelUserItem(store, { sessionId, notificationId, nowMs }) -> notification` (só o dono; reserva → `cancelled`; notificação → `dismissed`)
  - `listUserItems(store, { sessionId = null, status = 'all' }) -> notification[]` (cada um com `reservation` anexada quando houver)

- [ ] **Step 1: Escrever os testes**

```js
test('IA pede horário: nasce pending_user e o usuário confirma', () => {
  const { store, agent } = makeEnv();
  const now = at(26, 10);
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Assistir cena3.mp4', refs: ['renders/cena3.mp4'], durationMin: 45, nowMs: now });
  assert.equal(r.reservation.status, 'pending_user');
  assert.equal(r.reservation.start_at, at(26, 10, 15));
  assert.equal(r.notification.kind, 'reservation_request');
  const out = respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: now });
  assert.equal(out.reservation.status, 'scheduled');
  const inbox = store.consumePendingMessages(agent.id);
  assert.equal(inbox[0].type, 'USER_CONFIRMED');
});

test('propor outro horário confirma no novo horário, mesmo fora da janela', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'Testar fase 2', durationMin: 60, nowMs: at(26, 10) });
  const out = respondToNotification(store, { id: r.notification.id, action: 'reschedule', startAt: at(26, 23), nowMs: at(26, 10) });
  assert.equal(out.reservation.status, 'scheduled');
  assert.equal(out.reservation.start_at, at(26, 23));
  assert.equal(store.consumePendingMessages(agent.id)[0].type, 'USER_RESCHEDULED');
});

test('pergunta respondida volta como ANSWER encadeada', () => {
  const { store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Azul ou verde?', nowMs: at(26, 10) });
  respondToNotification(store, { id: q.notification.id, action: 'answer', text: 'Verde', nowMs: at(26, 10, 5) });
  const reply = store.findReply(q.origin_msg_id, agent.id);
  assert.equal(reply.type, 'ANSWER');
  assert.match(reply.summary + (reply.body_inline || ''), /Verde/);
});

test('responder item já fechado não duplica mensagem', () => {
  const { store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Ok?', nowMs: at(26, 10) });
  respondToNotification(store, { id: q.notification.id, action: 'answer', text: 'sim', nowMs: at(26, 10) });
  assert.throws(() => respondToNotification(store, { id: q.notification.id, action: 'answer', text: 'sim', nowMs: at(26, 10) }), /NOTIFICATION_CLOSED/);
  assert.equal(store.consumePendingMessages(agent.id).length, 1);
});

test('duas IAs não seguram o mesmo horário do usuário', () => {
  const { store, agent, repo } = makeEnv();
  const other = store.registerSession({ sessionId: 'cdx-agent002', engine: 'codex', repoPath: repo });
  const a = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  const b = requestUserReservation(store, { sessionId: other.id, summary: 'B', durationMin: 30, nowMs: at(26, 10) });
  assert.equal(b.reservation.start_at, a.reservation.end_at);
});
```

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/user-resource.test.mjs` · Expected: FAIL (módulo `user-center.mjs` inexistente).
- [ ] **Step 3: Implementar `src/user-center.mjs`** e os tipos novos em `protocol.mjs`. Inserções de mensagens para `user-owner` vão por um método novo `store.insertUserBoundMessage({ fromSession, repoKey, repoRoot, type, priority, summary, action, refs, body }) -> message` (o `sendMessage` atual não resolve `user-owner` como destinatário).
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Commit** — `git add src/user-center.mjs src/protocol.mjs src/store.mjs tests/user-resource.test.mjs && git commit -m "feat: IA pede tempo, pergunta e faz pedidos ao usuário; usuário responde"`

---

### Task 5: Transições temporizadas e convivência com o agendador

**Files:**
- Modify: `src/user-center.mjs`, `src/store.mjs`
- Test: `tests/user-resource.test.mjs`

**Interfaces:**
- Consumes: Tarefa 4.
- Produces:
  - `advanceUserReservations(store, nowMs = Date.now()) -> { changed: Array<{ id, from, to }>, notifications: notification[] }`:
    - `pending_user` com `start_at <= now` → `expired`; notificação `expired`; msg `USER_EXPIRED`.
    - `scheduled` com `user` e `start_at <= now` → `in_use`.
    - `scheduled` com `user` e início em ≤ 10 min, `notified_start_soon = 0` → notificação `kind: 'reminder'` para o usuário; marca `notified_start_soon = 1`.
    - `in_use` com `user` e `end_at <= now` → `completed`; msg `USER_TIMEOUT`; a notificação de origem continua aceitando `answer`/`done`.
  - `store.advanceUserReservations(nowMs)` (wrapper), chamado no início de `listReservations`, `listNotifications`, `getNotification` e de toda função de `user-center.mjs` — modo preguiçoso.
  - Guardas em `BridgeStore`: `activateReservation`, `extendReservation`, `releaseReservation` (sem `force`) lançam `USER_RESOURCE_READONLY` quando `reservationHoldsUser(res) && res.owner_type === 'agent'`.
  - `sweepAbandonedReservations` e `checkReminders` (lado IA) ignoram reservas com `user`.
  - `computeCascadeShifts`: no `extend` de agente, reservas com `user` entram como fixas. Na reserva prioritária do usuário (`isUser`), reservas de atenção sobrepostas (`scheduled` **ou** `in_use`) são empurradas pela cascata e voltam para `pending_user`, com nova notificação `reservation_request` e msg `RESOURCE_DELAYED`.

- [ ] **Step 1: Escrever os testes**

```js
test('pedido sem resposta expira no início; confirmado vira in_use e depois timeout', () => {
  const { store, agent } = makeEnv();
  const a = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  store.advanceUserReservations(at(26, 10, 16));
  assert.equal(store.getReservation(a.reservation.id).status, 'expired');
  const b = requestUserReservation(store, { sessionId: agent.id, summary: 'B', durationMin: 30, nowMs: at(26, 11) });
  respondToNotification(store, { id: b.notification.id, action: 'confirm', nowMs: at(26, 11) });
  store.advanceUserReservations(b.reservation.start_at);
  assert.equal(store.getReservation(b.reservation.id).status, 'in_use');
  store.advanceUserReservations(b.reservation.end_at + 1);
  assert.equal(store.getReservation(b.reservation.id).status, 'completed');
  const types = store.consumePendingMessages(agent.id).map((m) => m.type);
  assert.ok(types.includes('USER_EXPIRED') && types.includes('USER_TIMEOUT'));
  respondToNotification(store, { id: b.notification.id, action: 'done', text: 'visto', nowMs: b.reservation.end_at + 60000 });
});

test('lembrete ao usuário 10 min antes', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, startAt: at(26, 15), nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  store.advanceUserReservations(at(26, 14, 51));
  assert.ok(store.listNotifications({ status: 'pending' }).some((n) => n.kind === 'reminder' && n.reservation_id === r.reservation.id));
});

test('IA não mexe no horário do usuário via bridge_resource', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, nowMs: at(26, 10) });
  assert.throws(() => store.extendReservation({ reservationId: r.reservation.id, extraMin: 30, sessionId: agent.id, caps: SIM_CAPS }), /USER_RESOURCE_READONLY/);
});

test('reserva de jogo sobre compromisso confirmado devolve para pending_user', () => {
  const { store, agent } = makeEnv();
  const r = requestUserReservation(store, { sessionId: agent.id, summary: 'A', durationMin: 30, startAt: at(26, 15), nowMs: at(26, 10) });
  respondToNotification(store, { id: r.notification.id, action: 'confirm', nowMs: at(26, 10) });
  store.reserveResources({ ownerType: 'user', preset: 'gaming', startAt: at(26, 14, 30), durationMin: 120, caps: SIM_CAPS, nowMs: at(26, 10) });
  const moved = store.getReservation(r.reservation.id);
  assert.equal(moved.status, 'pending_user');
  assert.ok(moved.start_at >= at(26, 16, 30));
});
```

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/user-resource.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar** conforme Interfaces. Os testes do agendador existentes (`resources-multiteam`) devem continuar verdes.
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Commit** — `git add src/user-center.mjs src/store.mjs tests/user-resource.test.mjs && git commit -m "feat: transições temporizadas da agenda do usuário e guardas no agendador"`

---

### Task 6: Regras de notificação e aviso nativo do SO

**Files:**
- Modify: `src/user-center.mjs`, `src/store.mjs`
- Create: `src/notifier.mjs`
- Test: `tests/notifications.test.mjs`

**Interfaces:**
- Produces:
  - `evaluateNotificationRules(store, message) -> notification|null` — chamado ao fim de `sendMessage` para cada mensagem cujo `from_session` não comece com `user-`/`system-`; regra casa quando `types` (vazio = todos) contém o tipo, `priority >= min_priority` (ordem `low<normal<high<urgent`), `teams`/`scopes` (vazios = todos). Cria uma notificação `kind: 'alert'` por mensagem (mesmo que várias regras casem). Se nenhuma regra casada tiver `os_notify`, marca `os_notified_at = created_at` (só aparece no painel).
  - `isQuietNow(settings, nowMs) -> boolean`
  - `src/notifier.mjs`:
    - `buildOsNotifyCommand(platform: 'win32'|'linux'|'darwin', { title, text, url }) -> { file: string, args: string[] } | null` — Windows: `powershell.exe` com `-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand <base64 UTF-16LE>`; o script lê título/texto/url já escapados para XML e embutidos como literais de string PowerShell entre aspas simples (aspa simples duplicada). Linux: `notify-send` com `[title, text]`. macOS: `osascript -e` com escape de `"` e `\`.
    - `class NotificationDispatcher { constructor({ send = defaultSend, minIntervalMs = 5000, now = Date.now, port }) ; enqueue(notification): void ; flush(): number }` — `flush` envia no máximo 1 toast por `minIntervalMs`; havendo > 1 na fila, envia um só: título `Nexus`, texto `"<n> novas notificações"`, url do painel sem âncora; com 1, título `Nexus · <from_team>`, texto `summary`, url `http://127.0.0.1:<port>/dashboard#n=<id>`. `defaultSend` usa `spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true })` e não lança. Se `process.env.AGY_BRIDGE_OS_NOTIFY === '0'`, `defaultSend` não faz nada.

- [ ] **Step 1: Escrever os testes**

```js
test('regras padrão: BLOCKER e urgent viram alerta; STATUS normal não', () => {
  const { store, agent, repo } = makeEnv();
  const peer = store.registerSession({ sessionId: 'agy-peer0001', engine: 'antigravity', repoPath: repo });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'BLOCKER', summary: 'build quebrado' });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'STATUS', summary: 'ok' });
  store.sendMessage({ repoPath: repo, fromSessionId: agent.id, to: peer.id, type: 'STATUS', priority: 'urgent', summary: 'disco cheio' });
  assert.deepEqual(store.listNotifications({ status: 'pending' }).filter((n) => n.kind === 'alert').map((n) => n.summary).sort(), ['build quebrado', 'disco cheio']);
});

test('não perturbe cruza a meia-noite', () => {
  const s = { quiet_hours: { enabled: true, from: '23:00', to: '08:00' } };
  assert.equal(isQuietNow(s, at(26, 2)), true);
  assert.equal(isQuietNow(s, at(26, 12)), false);
});

test('comando de toast do Windows não executa texto injetado', () => {
  const cmd = buildOsNotifyCommand('win32', { title: "Nexus · time'x", text: 'a"b $(rm -rf /) `x` <tag>\nlinha 2 ação', url: 'http://127.0.0.1:7899/dashboard#n=n_1' });
  assert.equal(cmd.file, 'powershell.exe');
  const i = cmd.args.indexOf('-EncodedCommand');
  const script = Buffer.from(cmd.args[i + 1], 'base64').toString('utf16le');
  assert.ok(!script.includes('$(rm'), 'texto não pode aparecer fora de literal');
  assert.ok(script.includes("time''x"));
  assert.ok(script.includes('&lt;tag&gt;'));
});

test('dispatcher agrega rajadas e respeita intervalo', () => {
  const sent = []; let t = 0;
  const d = new NotificationDispatcher({ send: (n) => sent.push(n), now: () => t, minIntervalMs: 5000, port: 7899 });
  d.enqueue({ id: 'n_1', summary: 'a', from_team: 'x' }); d.enqueue({ id: 'n_2', summary: 'b', from_team: 'x' });
  d.flush(); assert.equal(sent.length, 1); assert.match(sent[0].text, /2 novas notificações/);
  d.enqueue({ id: 'n_3', summary: 'c', from_team: 'x' }); t = 1000; d.flush(); assert.equal(sent.length, 1);
  t = 6000; d.flush(); assert.equal(sent.length, 2); assert.match(sent[1].url, /#n=n_3$/);
});
```

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/notifications.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar** conforme Interfaces. Toast no Windows usa `Windows.UI.Notifications.ToastNotificationManager` com AppId `{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe` e `<toast activationType="protocol" launch="<url>">`.
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Verificação manual no Windows** — Run: `node -e "import('./src/notifier.mjs').then(m=>{const c=m.buildOsNotifyCommand('win32',{title:'Nexus · teste',text:'Olá, ação!',url:'http://127.0.0.1:7899/dashboard'});require('child_process').spawnSync(c.file,c.args)})"` · Expected: aparece um toast "Nexus · teste"; clicar abre o navegador na URL.
- [ ] **Step 6: Commit** — `git add src/notifier.mjs src/user-center.mjs src/store.mjs tests/notifications.test.mjs && git commit -m "feat: regras de notificação e aviso nativo do sistema operacional"`

---

### Task 7: Daemon — ações RPC, endpoints da central e ticker

**Files:**
- Modify: `src/daemon.mjs`
- Test: `tests/notifications.test.mjs`

**Interfaces:**
- Consumes: Tarefas 4–6.
- Produces:
  - Ações em `executeBridgeAction`: `user_reserve`, `user_ask`, `user_resolve`, `user_cancel`, `user_list`, `notifications_list`, `notification_respond`, `settings_get`, `settings_set` (parâmetros em camelCase, mesmos nomes das funções da Tarefa 4). Toda ação que cria/altera notificação chama `notify('notification', { repo_key: GLOBAL_REPO_KEY, id, status })` e, para mensagens geradas, `notify('message', msg)`.
  - `startDaemon` cria um `NotificationDispatcher({ port })`; ao evento `notification` com nova notificação e a cada tick de 15 s: `store.advanceUserReservations()`, depois `listOsPendingNotifications()` → se `!isQuietNow(settings)` → `enqueue` + `flush`; `markOsNotified` em todas as processadas (as do período silencioso também, sem toast).
  - SSE: eventos `notification` passam por todos os clientes (mesma regra de `resource`).
  - HTTP:
    - `GET /api/notifications?status=pending|all` → `{ notifications, pending_count }`
    - `POST /api/ui/notifications/respond` body `{ id, action, text?, start_at?, duration_min? }` → `{ ok, result }` (CSRF; erro → 400 com `error`)
    - `GET /api/notification-settings` → settings; `POST /api/ui/notification-settings` body = patch (CSRF)
  - `/api/ui/send-message` usa `repoPath` nulo e `fromSessionId: 'user-owner'` com `repo_key = GLOBAL_REPO_KEY` (sem `process.cwd()`).

- [ ] **Step 1: Escrever o teste** (padrão do teste CSRF existente em `resources-multiteam.test.mjs`)

```js
test('central via HTTP: listar, responder com CSRF, configurar', async () => {
  process.env.AGY_BRIDGE_OS_NOTIFY = '0';
  const { dir, store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Ok?' });
  store.close();
  const daemon = await startDaemon({ port: 0, dbPath: path.join(dir, 'bridge.db'), writeInfo: false });
  try {
    const base = `http://127.0.0.1:${daemon.port}`;
    const list = await (await fetch(`${base}/api/notifications?status=pending`)).json();
    assert.equal(list.pending_count, 1);
    const denied = await fetch(`${base}/api/ui/notifications/respond`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: q.notification.id, action: 'answer', text: 'sim' }) });
    assert.equal(denied.status, 403);
    const html = await (await fetch(`${base}/dashboard`)).text();
    const csrf = html.match(/x-ui-csrf['"]?\s*[:=]\s*['"]([a-f0-9]+)/i)[1];
    const ok = await (await fetch(`${base}/api/ui/notifications/respond`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-csrf': csrf }, body: JSON.stringify({ id: q.notification.id, action: 'answer', text: 'sim' }) })).json();
    assert.equal(ok.result.notification.status, 'answered');
    const set = await fetch(`${base}/api/ui/notification-settings`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-csrf': csrf }, body: JSON.stringify({ min_lead_min: 30 }) });
    assert.equal((await set.json()).result.min_lead_min, 30);
  } finally { await daemon.close(); }
});
```

(Se o retorno de `startDaemon` ou a forma de extrair o token CSRF diferirem, siga o teste CSRF existente.)

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/notifications.test.mjs` · Expected: FAIL (404).
- [ ] **Step 3: Implementar** conforme Interfaces.
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Commit** — `git add src/daemon.mjs tests/notifications.test.mjs && git commit -m "feat: endpoints da central de notificações, ticker e aviso nativo no daemon"`

---

### Task 8: Ferramenta MCP `bridge_user` + regras para os agentes

**Files:**
- Modify: `src/mcp-server.mjs`, `templates/protocol-rule.md`, `templates/bridge-skill.md`
- Test: `tests/notifications.test.mjs`

**Interfaces:**
- Consumes: ações da Tarefa 7.
- Produces: 9ª ferramenta `bridge_user` com o `inputSchema` da seção 7.3 do spec (`op` enum `reserve|ask|request|resolve|cancel|list`). `ask`/`request` com `wait_sec > 0` usam `client.wait({ kind: 'reply', replyToMsgId: origin_msg_id, timeoutSec: wait_sec })` e devolvem a resposta (ou `timed_out: true`). Saída em texto curto: `#n_id [status] tipo · horário · resumo`.
  - `protocol-rule.md`: nova seção "5. Falando com o Usuário" — usar `reserve` para trabalho humano longo (vídeo, áudio, texto, jogo), `ask` para dúvidas, `request` para ações; pointer-first em `refs`; nunca presumir confirmação; se o usuário responder no chat, chamar `bridge_user({ op: "resolve", notification_id, answer_summary })`.
  - `bridge-skill.md`: "Workflow F: Pedir tempo ou feedback do usuário" com o ciclo reserve → aguardar `USER_CONFIRMED`/`USER_RESCHEDULED` → no horário o usuário trabalha → `ANSWER` ou `resolve`.

- [ ] **Step 1: Escrever o teste**

```js
test('bridge_user via handler MCP: reserve, ask com espera e list', async () => {
  const { store, agent, repo } = makeEnv();
  const client = { call: async (a, p) => executeBridgeAction(store, a, p), wait: async () => ({ found: false, timed_out: true }) };
  const h = createMcpHandler({ client, engine: 'claude', defaultSessionId: agent.id, defaultRepoPath: repo });
  const tools = await h.listTools();
  assert.ok(tools.some((t) => t.name === 'bridge_user'));
  const r = await h.callTool('bridge_user', { op: 'reserve', summary: 'Ouvir mix.wav', refs: ['out/mix.wav'], duration_min: 20 });
  assert.match(r.content[0].text, /pending_user/);
  const a = await h.callTool('bridge_user', { op: 'ask', summary: 'Pode?', wait_sec: 1 });
  assert.match(a.content[0].text, /timed_out|aguardando/);
  const l = await h.callTool('bridge_user', { op: 'list' });
  assert.match(l.content[0].text, /Ouvir mix\.wav/);
});
```

(Ajuste `listTools`/`callTool` para os nomes que `createMcpHandler` de fato expõe; hoje `callTool` é interno — exporte-o no objeto retornado se ainda não estiver.)

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/notifications.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar** a ferramenta e os templates.
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam (o teste MCP existente que conta 8 ferramentas deve passar a esperar 9).
- [ ] **Step 5: Commit** — `git add src/mcp-server.mjs templates tests && git commit -m "feat: ferramenta MCP bridge_user e playbook para falar com o usuário"`

---

### Task 9: CLI `notifications` e `respond`

**Files:**
- Modify: `bin/bridge.mjs`
- Test: `tests/notifications.test.mjs`

**Interfaces:**
- Consumes: `BridgeClient.call` com as ações da Tarefa 7.
- Produces:
  - `bridge notifications [--all] [--json]` — uma linha por item: `#<id> [<status>] <KIND> <time>/<sessão> · <horário se reserva> · <summary>`
  - `bridge respond --id <n_id> (--confirm | --deny [--text ".."] | --reschedule "<hora>" [--duration <min>] | --answer "<texto>" | --done [--text ".."] | --dismiss | --cancel)` — exatamente uma ação; senão sai com código 2 e mensagem de uso. Imprime o novo status.
  - `help` lista os dois comandos.

- [ ] **Step 1: Escrever o teste**

```js
test('CLI lista e responde notificações', () => {
  const { dir, store, agent } = makeEnv();
  const q = askUser(store, { sessionId: agent.id, kind: 'question', summary: 'Verde?' });
  store.close();
  const env = { ...process.env, AGY_CLAUDE_BRIDGE_HOME: dir, AGY_CLAUDE_BRIDGE_PORT: '1', AGY_BRIDGE_OS_NOTIFY: '0' };
  const out = execFileSync(process.execPath, [BRIDGE_BIN, 'notifications'], { env, encoding: 'utf8' });
  assert.match(out, new RegExp(`#${q.notification.id} \\[pending\\] QUESTION`));
  const res = execFileSync(process.execPath, [BRIDGE_BIN, 'respond', '--id', q.notification.id, '--answer', 'sim'], { env, encoding: 'utf8' });
  assert.match(res, /answered/);
});
```

(`AGY_CLAUDE_BRIDGE_PORT: '1'` força o fallback SQLite direto; confirme no `BridgeClient` que o daemon não sobe — senão passe `--no-daemon` se existir ou use um home sem `daemon.json`.)

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/notifications.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Commit** — `git add bin/bridge.mjs tests/notifications.test.mjs && git commit -m "feat: comandos CLI notifications e respond"`

---

### Task 10: Painel — Notificações, sino, raia USUÁRIO e configurações

**Files:**
- Modify: `src/dashboard.mjs`
- Test: `tests/notifications.test.mjs`

**Interfaces:**
- Consumes: endpoints da Tarefa 7; evento SSE `notification`.
- Produces (ids no HTML, usados no teste):
  - `#notifBell` com `#notifCount`; título `document.title = "(<n>) Nexus"` quando n > 0.
  - Aba `#tabNotif` ("🔔 Notificações"), primeira aba e padrão; `#viewNotif` com `#notifPending` e `#notifHistory`.
  - Cartões conforme o desenho da seção 8.4 do spec, com botões `data-action="confirm|deny|reschedule|answer|done|dismiss|cancel"`; campo de horário aceita `DD/MM HH:MM`; resposta enviada a `POST /api/ui/notifications/respond`.
  - `#n=<id>` na URL abre a aba, rola até o cartão e o destaca.
  - Gantt: raia `USUÁRIO` para o recurso `user`; `pending_user` em contorno tracejado.
  - `#notifSettingsForm`: disponibilidade (`from`/`to`), antecedência, não perturbe, lista de regras (ativar/desativar, tipos, prioridade mínima, times, aviso nativo).

- [ ] **Step 1: Escrever o teste de estrutura**

```js
test('painel contém a central de notificações', () => {
  const html = renderDashboardHtml({ defaultPort: 7899, uiCsrfToken: 'abc' });
  for (const id of ['notifBell', 'notifCount', 'tabNotif', 'viewNotif', 'notifPending', 'notifHistory', 'notifSettingsForm']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.ok(html.includes('/api/ui/notifications/respond'));
});
```

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/notifications.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar** (seguir o estilo de cartões/abas existente do arquivo).
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Verificação no navegador** — Run: `node bin/bridge.mjs daemon --port 7899` (em segundo plano); criar um pedido com `node -e` chamando `requestUserReservation` (ou via MCP); abrir `http://127.0.0.1:7899/dashboard`. Expected: sino com 1, cartão com Confirmar/Negar/Propor horário; confirmar atualiza o cartão sem recarregar; a raia USUÁRIO mostra o bloco; salvar a janela 08:00–21:00 persiste após recarregar.
- [ ] **Step 6: Commit** — `git add src/dashboard.mjs tests/notifications.test.mjs && git commit -m "feat: central de notificações no painel"`

---

### Task 11: Hooks do Codex

**Files:**
- Modify: `src/hooks.mjs`, `src/protocol.mjs`
- Create: `tests/codex.test.mjs` (adicionar ao `package.json`)

**Interfaces:**
- Produces:
  - `deriveSessionId('codex', id)` → prefixo `cdx-`.
  - `evaluateHook({ engine: 'codex', event, payload, dbPath })` — mesmo formato de saída do Claude; o handler do Claude vira `handleClaudeStyleHook(engine, event, payload, dbPath, { extractTargets })`.
  - `extractApplyPatchPaths(patchText: string) -> string[]` (exportado): caminhos das linhas `*** Add File: `, `*** Update File: `, `*** Delete File: `, `*** Move to: `; sem repetição; com espaços e barras invertidas preservados (a normalização fica com `toRepoRelativePath`).
  - Codex `PreToolUse`: alvos = `extractApplyPatchPaths(tool_input.command)` quando `tool_name === 'apply_patch'`, senão `tool_input.file_path|path`; nega se **qualquer** alvo estiver bloqueado (motivo cita o primeiro).
  - Codex `Stop`: se `payload.stop_hook_active === true`, retorna `{}` sem consumir mensagens.

- [ ] **Step 1: Escrever os testes**

```js
test('extractApplyPatchPaths lê todos os arquivos do patch', () => {
  const patch = '*** Begin Patch\n*** Update File: src/a.mjs\n@@\n-x\n+y\n*** Add File: docs\\b.md\n+oi\n*** Update File: src/c.mjs\n*** Move to: src/d.mjs\n*** Delete File: old/e.txt\n*** End Patch';
  assert.deepEqual(extractApplyPatchPaths(patch), ['src/a.mjs', 'docs\\b.md', 'src/c.mjs', 'src/d.mjs', 'old/e.txt']);
});

test('Codex: SessionStart injeta banner cdx-, PreToolUse nega patch com arquivo bloqueado, Stop evita laço', () => {
  const { dir, repo, store } = makeEnv();
  const dbPath = path.join(dir, 'bridge.db');
  const start = evaluateHook({ engine: 'codex', event: 'SessionStart', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, hook_event_name: 'SessionStart', source: 'startup' } });
  assert.match(start.hookSpecificOutput.additionalContext, /session_id="cdx-thrabc12"/);
  const r = resolveRepoInfo(repo);
  store.acquireLocks({ repoKey: r.repoKey, repoRoot: r.repoRoot, sessionId: 'cc-agent001', paths: ['src/'], reason: 'refactor' });
  const pre = evaluateHook({ engine: 'codex', event: 'PreToolUse', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** Update File: src/x.mjs\n*** End Patch' } } });
  assert.equal(pre.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(pre.hookSpecificOutput.permissionDecisionReason, /src\/x\.mjs/);
  store.sendMessage({ repoPath: repo, fromSessionId: 'cc-agent001', to: 'cdx-thrabc12', type: 'QUESTION', summary: 'oi?' });
  assert.deepEqual(evaluateHook({ engine: 'codex', event: 'Stop', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, stop_hook_active: true } }), {});
  const stop = evaluateHook({ engine: 'codex', event: 'Stop', dbPath, payload: { session_id: 'thr_abc12345', cwd: repo, stop_hook_active: false } });
  assert.equal(stop.decision, 'block');
});
```

(O id esperado `cdx-thrabc12` segue `deriveSessionId`: remove `_`, 8 primeiros caracteres em minúsculas.)

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/codex.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar.** Os testes de hooks do Claude/Antigravity devem continuar verdes.
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Commit** — `git add src/hooks.mjs src/protocol.mjs tests/codex.test.mjs package.json && git commit -m "feat: hooks do Codex com proteção de locks em apply_patch"`

---

### Task 12: MCP com engine `codex` e `AMBIGUOUS_SESSION`

**Files:**
- Modify: `src/mcp-server.mjs`, `bin/bridge.mjs`, `src/dashboard.mjs` (selo da engine)
- Test: `tests/codex.test.mjs`

**Interfaces:**
- Produces:
  - `createMcpHandler({ engine: 'codex' })`: sem `session_id` nos argumentos nem sessão vinculada, se `list_sessions` do repo tiver > 1 sessão ativa com `engine === 'codex'`, a chamada da ferramenta retorna erro MCP com texto começando por `AMBIGUOUS_SESSION:` e listando os ids; com exatamente 1, usa essa; com 0, segue o fluxo atual.
  - `bridge mcp --engine codex` e `bridge status/peers` aceitam `codex`; o painel mostra o selo `codex` (cor própria) nas sessões.

- [ ] **Step 1: Escrever o teste**

```js
test('MCP codex recusa adivinhar entre duas sessões', async () => {
  const { store, repo } = makeEnv();
  store.registerSession({ sessionId: 'cdx-aaaa1111', engine: 'codex', repoPath: repo });
  store.registerSession({ sessionId: 'cdx-bbbb2222', engine: 'codex', repoPath: repo });
  const client = { call: async (a, p) => executeBridgeAction(store, a, p), wait: async () => ({}) };
  const h = createMcpHandler({ client, engine: 'codex', defaultRepoPath: repo });
  const res = await h.callTool('bridge_inbox', {});
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /^AMBIGUOUS_SESSION:.*cdx-aaaa1111.*cdx-bbbb2222/s);
  const ok = await h.callTool('bridge_inbox', { session_id: 'cdx-aaaa1111' });
  assert.notEqual(ok.isError, true);
});
```

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/codex.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Commit** — `git add src/mcp-server.mjs bin/bridge.mjs src/dashboard.mjs tests/codex.test.mjs && git commit -m "feat: engine codex no MCP e recusa de sessão ambígua"`

---

### Task 13: Instalador, desinstalador e doctor do Codex

**Files:**
- Modify: `src/installer.mjs`
- Test: `tests/codex.test.mjs`

**Interfaces:**
- Produces:
  - `installRepo` também escreve: `.codex/config.toml` (bloco entre `# BEGIN AGY-CLAUDE-BRIDGE` e `# END AGY-CLAUDE-BRIDGE` contendo `[mcp_servers.agy-claude-bridge]`, `command = "node"`, `args = ["<bin>", "mcp", "--engine", "codex"]`, com o caminho escapado como string TOML básica); `.codex/hooks.json` (merge preservando hooks alheios; remove entradas antigas que contenham `hook --engine codex`; eventos `SessionStart`, `UserPromptSubmit`, `PreToolUse` com matcher `^apply_patch$|Edit|Write`, `PostToolUse` com matcher `*`, `Stop`; `timeout: 10`); bloco `<!-- BEGIN/END AGY-CLAUDE-BRIDGE -->` com `protocol-rule.md` em `AGENTS.md` da raiz. `targets` inclui os três.
  - `installGlobal` faz o mesmo em `codexHome = process.env.CODEX_HOME || path.join(homeDir, '.codex')` (`config.toml`, `hooks.json`, `AGENTS.md`) com backup `.bak`.
  - `uninstallRepo`/`uninstallGlobal` removem bloco TOML, entradas do `hooks.json` e bloco do `AGENTS.md`, preservando o resto.
  - `runDoctor` adiciona checks `codex_mcp`, `codex_hooks`, `codex_agents_md` e `codex_hooks_enabled` (falha se o `config.toml` tiver `hooks = false` dentro de `[features]`); o detalhe dos checks Codex lembra: `"aprove os hooks com /hooks no Codex e marque o projeto como confiável"`.

- [ ] **Step 1: Escrever o teste**

```js
test('instalação Codex no repo é não destrutiva e reversível', () => {
  const { repo } = makeEnv();
  fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.codex', 'config.toml'), 'model = "gpt-5"\n');
  fs.writeFileSync(path.join(repo, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo meu' }] }] } }));
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Regras do projeto\n');
  installRepo(repo); installRepo(repo); // idempotente
  const toml = fs.readFileSync(path.join(repo, '.codex', 'config.toml'), 'utf8');
  assert.ok(toml.startsWith('model = "gpt-5"'));
  assert.equal(toml.match(/\[mcp_servers\.agy-claude-bridge\]/g).length, 1);
  assert.match(toml, /"mcp", "--engine", "codex"/);
  const hooks = JSON.parse(fs.readFileSync(path.join(repo, '.codex', 'hooks.json'), 'utf8')).hooks;
  assert.ok(hooks.Stop.some((g) => g.hooks.some((h) => h.command === 'echo meu')));
  assert.equal(hooks.Stop.filter((g) => g.hooks.some((h) => h.command.includes('hook --engine codex'))).length, 1);
  assert.equal(hooks.PreToolUse[0].matcher, '^apply_patch$|Edit|Write');
  assert.ok(runDoctor({ repoPath: repo }).checks.filter((c) => c.label.startsWith('codex_')).every((c) => c.ok));
  uninstallRepo(repo);
  assert.equal(fs.readFileSync(path.join(repo, '.codex', 'config.toml'), 'utf8').trim(), 'model = "gpt-5"');
  assert.equal(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8').trim(), '# Regras do projeto');
});

test('doctor acusa hooks desligados no Codex', () => {
  const { repo } = makeEnv();
  installRepo(repo);
  fs.appendFileSync(path.join(repo, '.codex', 'config.toml'), '\n[features]\nhooks = false\n');
  assert.equal(runDoctor({ repoPath: repo }).checks.find((c) => c.label === 'codex_hooks_enabled').ok, false);
});
```

- [ ] **Step 2: Rodar e ver falhar** — Run: `node --test tests/codex.test.mjs` · Expected: FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4: Rodar** — Run: `npm test` · Expected: todos passam.
- [ ] **Step 5: Verificação real com Codex (se instalado)** — Run: `node bin/bridge.mjs install --repo <projeto-teste>`, abrir `codex` no projeto, aprovar com `/hooks`, perguntar "qual é o seu session_id do Nexus?" · Expected: o banner `cdx-...` aparece no contexto; `bridge_status` funciona.
- [ ] **Step 6: Commit** — `git add src/installer.mjs tests/codex.test.mjs && git commit -m "feat: instalação, remoção e diagnóstico do Codex"`

---

### Task 14: Documentação final e verificação completa

**Files:**
- Modify: `README.md`, `PROTOCOL.md`, `package.json` (descrição e keywords incluem Codex), `CLAUDE.md` (local)

**Interfaces:** nenhuma.

- [ ] **Step 1: README** — atualizar conforme seção 10 do spec:
  - Abertura e Motivação: três ferramentas (Antigravity, Claude Code, Codex) + o usuário.
  - Diagrama: caixa do Codex e caixa "Usuário (painel / notificação do SO)".
  - Tabela de módulos: `src/user-center.mjs`, `src/notifier.mjs`.
  - Seções novas "Usuário como recurso" (estados, janela 09:00–22:00, antecedência 15 min, propor horário = confirmar) e "Central de notificações" (tipos, regras padrão, não perturbe, toast).
  - Instalação do Codex: arquivos escritos, aprovação via `/hooks`, projeto confiável.
  - Referência MCP com **9** ferramentas (incluindo `bridge_user`); comandos `notifications`/`respond`; variável `AGY_BRIDGE_OS_NOTIFY`; contagem de testes real.
- [ ] **Step 2: PROTOCOL.md** — recurso `user`, diagrama de estados (7.2 do spec), novos tipos de mensagem, regras de notificação.
- [ ] **Step 3: Verificação**
  - Run: `npm test` · Expected: `fail 0`; anotar o total de testes e conferir que bate com o README.
  - Run: `node tests/docker-simulation.mjs` · Expected: termina sem erro.
  - Run: `grep -rniE "gpus\.md|Regras? [0-9]|Rules? [0-9]" --include=*.mjs --include=*.md .` · Expected: sem saída.
  - Run: `grep -c "bridge_user" README.md PROTOCOL.md templates/protocol-rule.md` · Expected: ≥ 1 em cada.
- [ ] **Step 4: Commit** — `git add README.md PROTOCOL.md package.json && git commit -m "docs: README e protocolo atualizados para usuário como recurso, notificações e Codex"`
