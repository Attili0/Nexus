# Skills de coordenação — Plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** As IAs conectadas ao Nexus se chamam sozinhas por mensagem e sabem, por skills, quando e como dividir o trabalho.

**Architecture:** Um arquivo de estado por sessão (`.agent-bridge/signals/<id>.state.json`) diz se ela está ativa ou escutando; um processo de escuta, aberto pelo hook de fim de vez da própria ferramenta, entrega a mensagem e acorda a sessão, com freio de 10 despertares. As skills têm uma fonte única em `templates/skills/`, e `src/skills.mjs` monta os três formatos, que o instalador copia.

**Tech Stack:** Node.js ≥ 22.5, módulos nativos (`node:sqlite`, `node:fs`, `node:test`), ES modules `.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-27-skills-de-coordenacao-design.md`

## Global Constraints

- Zero dependências, sem build. Windows é a plataforma principal; Linux continua funcionando.
- O Nexus não abre processos para notificar. A escuta é aberta pelo hook da ferramenta de IA.
- Hooks falham abertos. Os que não são de escuta não abrem SQLite quando não há nada pendente.
- Freio: **10** despertares seguidos sem o usuário escrever (ajustável). Autonomia padrão: `por_tamanho`.
- Descrição de skill: no máximo **300** caracteres, começa por "Use quando" e não resume o conteúdo.
- Tamanho: central até **900** palavras; skill de caso até **500**; regra do projeto (`protocol-rule.md` já com o catálogo) até **432** palavras, o tamanho atual.
- Testes de skill com agentes: teto de **30** execuções, em modelo barato do Claude (Haiku). Ao atingir o teto, parar e consultar o usuário.
- Textos em português. O documento antigo de agendamento de GPUs não é mencionado em lugar nenhum.
- `src/dashboard.mjs`: o `<script>` fica em template literal; escrever `\\'`, nunca `\'`.
- Testes que chamam o instalador passam `homeDir` temporário; nenhum teste toca a pasta real do usuário.
- Commits no branch `skills-de-coordenacao`; nenhum push ou merge sem o usuário pedir.

## Review Focus

1. A janela da IA é fechada durante a escuta: a mensagem que chegar depois não pode ser consumida e perdida. (teste na Tarefa 3)
2. O usuário escreve no instante em que chega uma mensagem: ela é entregue uma vez só. (Tarefa 3)
3. O despertar parece uma fala do usuário para a ferramenta: não pode zerar o freio. (Tarefa 3)
4. O usuário já tem skills próprias em `.claude/skills` ou `.agents/skills`: instalar, trocar de formato e remover não tocam nelas. (Tarefa 9)
5. Banco de dados criado por versão anterior, com tarefas de `assigned_to` em texto livre: listar e assumir continuam funcionando. (Tarefa 4)

## Mapa de arquivos

| Arquivo | Responsabilidade |
|---|---|
| `src/presence.mjs` (novo) | Estado da sessão em arquivo: ler, gravar, renovar, classificar |
| `src/listen.mjs` (novo) | Laço de escuta, freio e texto entregue ao acordar |
| `src/skills.mjs` (novo) | Catálogo, montagem dos três formatos, cópia e remoção, detecção do formato |
| `templates/skills/` (novo) | Fonte única: `central.md`, `casos/*.md`, `roteirizar.md`, `catalogo.json` |
| `tests/listen.test.mjs`, `tests/tasks.test.mjs`, `tests/skills.test.mjs` (novos) | Testes por assunto; entram no script `test` do `package.json` |
| `tests/skills/cenarios.md`, `tests/skills/resultados.md` (novos) | Cenários com agentes e o que foi observado; reaproveitados na etapa de agentes locais |
| `src/store.mjs`, `src/hooks.mjs`, `src/daemon.mjs`, `src/mcp-server.mjs`, `src/installer.mjs`, `src/dashboard.mjs`, `bin/bridge.mjs` | Alterações pontuais descritas em cada tarefa |
| `templates/bridge-skill.md` | Removido na Tarefa 9 |

---

### Task 1: Prova de que a escuta acorda cada ferramenta (com o usuário)

Descartável: fica no diretório temporário da sessão, não entra no repositório. O resultado decide a Tarefa 3.

**Interfaces:**
- Produces: seção "Resultado da prova" no fim da spec, com uma linha por ferramenta: `acorda` sim/não, `janela livre durante a espera` sim/não, `o que acontece ao fechar a janela`.

- [ ] **Step 1: Montar dois projetos de prova** com um `espera.mjs` que aguarda surgir um arquivo `sinal.txt` ao lado dele. Para o Claude Code: `.claude/settings.json` com hooks `Stop` e `SessionStart`, `asyncRewake: true`, `timeout: 86400`; ao ver o sinal, escreve "Responda apenas: ACORDEI" em stderr e sai com código 2. Para o Antigravity: `.agents/hooks.json` com hook `Stop`, `timeout: 86400`; ao ver o sinal, imprime `{"decision":"continue","reason":"Responda apenas: ACORDEI"}`. O script registra em `log.txt` início, fim, PID e se o processo pai segue vivo a cada 5 s.
- [ ] **Step 2: Pedir ao usuário** que abra cada projeto na ferramenta, aceite a confiança da pasta, escreva "oi", espere a resposta e não escreva mais nada.
- [ ] **Step 3: Criar `sinal.txt`** e verificar. Esperado: a sessão responde "ACORDEI" sem o usuário escrever.
- [ ] **Step 4: Repetir sem criar o sinal**, pedindo ao usuário que escreva durante a espera e depois feche a janela. Registrar pelo `log.txt` o destino do processo.
- [ ] **Step 5: Registrar o resultado na spec e fazer commit** (`docs: resultado da prova de escuta`).

**Decisão:** se uma ferramenta não acordar, ou se a espera impedir o usuário de escrever, **parar e rever com ele** o mecanismo dela antes da Tarefa 3. O Codex não está instalado: segue como na spec e é marcado como não testado na documentação.

---

### Task 2: Configurações novas e estado das sessões

**Files:**
- Create: `src/presence.mjs`; Test: `tests/listen.test.mjs`
- Modify: `src/store.mjs` (`DEFAULT_USER_SETTINGS`, `setUserSettings`, `syncWakeSignal`), `src/paths.mjs`, `src/protocol.mjs`, `package.json`

**Interfaces:**
- Produces:
  - Configurações: `autonomy: 'por_tamanho'|'livre'|'sempre_perguntar'`, `script_author: 'perguntar'|'claude'|'antigravity'|'codex'`, `listen: { claude: true, codex: true, antigravity: true }`, `wake_limit: 10` (inteiro de 1 a 100).
  - `src/paths.mjs`: `getStateFilePath(repoRoot, sessionId): string` → `signals/<id>.state.json`.
  - `src/protocol.mjs`: `WAKE_TYPES: string[]` = `TASK_DELEGATE, REVIEW_REQ, REVIEW_RES, QUESTION, ANSWER, BLOCKER, RESOURCE_HANDOFF, RESOURCE_DELAYED, RESOURCE_CHALLENGE, RESOURCE_REMINDER, USER_PREEMPTION, USER_CONFIRMED, USER_DENIED, USER_RESCHEDULED, USER_EXPIRED, USER_TIMEOUT`.
  - O arquivo `.wake` ganha `wakeable: number` (pendentes cujo tipo está em `WAKE_TYPES`).
  - `src/presence.mjs`: `readState(repoRoot, sessionId): { state: 'active'|'listening'|'idle', token: string|null, wakes: number, braked: boolean, updated_at: number } | null`; `writeState(repoRoot, sessionId, patch): void` (mescla e renova `updated_at`); `presenceOf(repoRoot, sessionId, nowMs = Date.now()): 'ativa'|'escutando'|'fora'`; constantes `ACTIVE_TTL_MS = 600000`, `LISTEN_TTL_MS = 45000`.

- [ ] **Step 1: Escrever os testes que falham**

```js
test('configurações de coordenação têm padrões e validam', () => {
  const s = store.getUserSettings();
  assert.equal(s.autonomy, 'por_tamanho');
  assert.equal(s.script_author, 'perguntar');
  assert.deepEqual(s.listen, { claude: true, codex: true, antigravity: true });
  assert.equal(s.wake_limit, 10);
  store.setUserSettings({ listen: { codex: false } });
  assert.deepEqual(store.getUserSettings().listen, { claude: true, codex: false, antigravity: true });
  for (const bad of [{ autonomy: 'x' }, { script_author: 'x' }, { wake_limit: 0 }, { wake_limit: 101 }, { listen: { outro: true } }]) {
    assert.throws(() => store.setUserSettings(bad), /INVALID_SETTINGS/);
  }
});
test('presença: ativa, escutando e fora, com validade', () => {
  assert.equal(presenceOf(root, id), 'fora');
  writeState(root, id, { state: 'active' });
  assert.equal(presenceOf(root, id), 'ativa');
  assert.equal(presenceOf(root, id, Date.now() + 600001), 'fora');
  writeState(root, id, { state: 'listening', token: 't1' });
  assert.equal(presenceOf(root, id), 'escutando');
  assert.equal(presenceOf(root, id, Date.now() + 45001), 'fora');
  writeState(root, id, { state: 'idle' });
  assert.equal(presenceOf(root, id), 'fora');
});
test('sinal de despertar conta só mensagens que pedem ação', () => {
  send('STATUS'); assert.equal(readWake().wakeable, 0);
  send('QUESTION'); assert.equal(readWake().wakeable, 1);
});
```

- [ ] **Step 2: Rodar e ver falhar.** `node --test tests/listen.test.mjs` → FAIL (exportações inexistentes).
- [ ] **Step 3: Implementar** as interfaces acima. `readState` devolve `null` se o arquivo não existir ou estiver corrompido. Acrescentar o arquivo de teste ao script `test`.
- [ ] **Step 4: Rodar.** `npm test` → tudo passa.
- [ ] **Step 5: Commit** `feat: configurações de coordenação e estado das sessões`.

---

### Task 3: Escuta e freio

**Files:**
- Create: `src/listen.mjs`; Test: `tests/listen.test.mjs`
- Modify: `src/hooks.mjs`, `bin/bridge.mjs` (caso `hook`), `src/installer.mjs` (entradas de hook das três ferramentas), `tests/hooks-e2e.test.mjs`, `tests/codex.test.mjs`

**Interfaces:**
- Consumes: tudo o que a Tarefa 2 produz.
- Produces:
  - `src/listen.mjs`: `waitForWake({ sessionId, engine, repoRoot, dbPath = null, pollMs = 350, heartbeatMs = 10000, maxMs = 86400000, parentAlive = defaultParentAlive }): Promise<{ reason: 'message'|'superseded'|'disabled'|'braked'|'orphan'|'expired', text: string }>`; `takeWake({ store, sessionId, repoRoot }): { text: string } | { braked: true } | null`, usada também pelo `Stop` imediato.
  - CLI: `hook --engine claude --event Listen` escreve o texto em stderr e sai com **código 2** se `reason === 'message'`, senão sai com 0 e sem saída. Em `codex` e `antigravity`, `--event Stop` espera depois de não achar nada pendente e imprime o JSON de continuação da ferramenta (`{"decision":"block"|"continue","reason":text}`) ou `{}`.

**Regras de estado (decidem os casos que os testes não mostram):**
- `SessionStart`, `UserPromptSubmit`, `PostToolUse` e `PreInvocation` gravam `active`; se já estiver `active`, só renovam.
- Zeram `wakes` e `braked`: `UserPromptSubmit` cujo `prompt` **não** contém `<BRIDGE_INBOX`; `PreInvocation` com `invocationNum === 0` e estado diferente de `active`.
- `waitForWake` grava `listening` com um `token` próprio e sai com `superseded` se o estado ou o token mudar. Confere `listen[engine]` ao começar e a cada batimento; desligada, grava `idle`.
- `takeWake` só entrega se `wakeable > 0`; entrega **todas** as pendentes, soma 1 a `wakes` e grava `active`. Se `wakes >= wake_limit`, não consome nada, grava `idle` e `braked: true` e cria **um** alerta na central: `A sessão <id> parou de acordar sozinha após <n> mensagens seguidas. Escreva nela para continuar.`
- Antes de consumir, `waitForWake` confere `parentAlive()`; se o pai morreu, sai com `orphan` sem consumir. O Step 4 da Tarefa 1 define como detectar isso no Windows; o padrão é `process.kill(process.ppid, 0)`.
- Antigravity só espera se `fullyIdle !== false` e `terminationReason` não for `USER_CANCELED` nem `ERROR`.
- Codex deixa de ignorar `stop_hook_active`: o consumo atômico e o freio evitam o laço.
- Claude: `SessionEnd` grava `idle`, o que encerra a escuta. O hook `Interrupt` não é usado, porque versões antigas do Claude Code não o aceitam.
- Entradas novas do instalador: Claude ganha, em `Stop` e `SessionStart`, um comando `--event Listen` com `asyncRewake: true` e `timeout: 86400`, e `SessionEnd`; Codex e Antigravity passam `Stop` para `timeout: 86400`; Codex ganha `SessionEnd`.

- [ ] **Step 1: Escrever os testes que falham**, com `pollMs: 20` e `heartbeatMs: 50`:

```js
test('mensagem que pede ação acorda; aviso de situação não', async () => {
  const w = waitForWake(opts); await until(() => presenceOf(root, id) === 'escutando');
  send('STATUS', 'aviso'); await sleep(150); assert.equal(presenceOf(root, id), 'escutando');
  send('QUESTION', 'oi?'); const r = await w;
  assert.equal(r.reason, 'message'); assert.match(r.text, /oi\?/); assert.match(r.text, /aviso/);
  assert.equal(presenceOf(root, id), 'ativa'); assert.equal(readState(root, id).wakes, 1);
});
test('freio: ao atingir o limite não consome, avisa uma vez e volta quando o usuário escreve', async () => {
  store.setUserSettings({ wake_limit: 2 }); writeState(root, id, { state: 'active', wakes: 2 });
  send('QUESTION', 'mais uma'); assert.equal((await waitForWake(opts)).reason, 'braked');
  await waitForWake(opts);
  assert.equal(store.countPendingMessages(id), 1);
  assert.equal(store.listNotifications({}).filter(n => /parou de acordar/.test(n.summary)).length, 1);
  hook('UserPromptSubmit', { prompt: 'continue' }); assert.equal(readState(root, id).wakes, 0);
});
test('despertar com cara de fala do usuário não zera o freio', () => {
  writeState(root, id, { state: 'active', wakes: 3 });
  hook('UserPromptSubmit', { prompt: '<BRIDGE_INBOX to="x" count="1">…' });
  assert.equal(readState(root, id).wakes, 3);
});
test('janela fechada: a escuta órfã não consome a mensagem', async () => {
  const w = waitForWake({ ...opts, parentAlive: () => false }); send('QUESTION', 'oi?');
  assert.equal((await w).reason, 'orphan'); assert.equal(store.countPendingMessages(id), 1);
});
test('usuário escreve e mensagem chega juntos: entrega única', async () => {
  const w = waitForWake(opts); await until(() => presenceOf(root, id) === 'escutando');
  send('QUESTION', 'única'); const out = JSON.stringify(hook('UserPromptSubmit', { prompt: 'oi' }));
  const r = await w; assert.equal([out, r.text].filter(t => t.includes('única')).length, 1);
});
test('segunda escuta substitui a primeira; desligar encerra', async () => { /* 1ª: superseded; setUserSettings({listen:{claude:false}}) → 2ª: disabled, presença 'fora' */ });
test('CLI: Listen do Claude sai com código 2 e texto em stderr; Stop do Codex e do Antigravity continuam a vez', () => { /* processos reais, mensagem pendente antes: status 2 + stderr; decision 'block'; decision 'continue' */ });
test('Antigravity cancelado pelo usuário ou com tarefa em segundo plano não espera', () => { /* payloads com USER_CANCELED e fullyIdle:false → {} em menos de 2 s */ });
```

Atualizar os testes existentes: em `hooks-e2e`, o `STATUS` do passo 5 vira `QUESTION`, e um `STATUS` sozinho no `Stop` devolve `{}`; em `codex.test`, `stop_hook_active: true` com pergunta pendente passa a devolver `block`, e a chamada seguinte `{}`.

- [ ] **Step 2: Rodar e ver falhar.** `node --test tests/listen.test.mjs` → FAIL (`waitForWake` não existe).
- [ ] **Step 3: Implementar** `src/listen.mjs`, as regras nos hooks e as entradas do instalador.
- [ ] **Step 4: Rodar.** `npm test` → tudo passa.
- [ ] **Step 5: Repetir a prova da Tarefa 1 com o código real**, instalando em um projeto temporário e mandando uma pergunta com `bridge.mjs send`. Esperado: a sessão parada responde, e o Kaspersky do usuário não acusa o processo de escuta (se acusar, parar e rever com ele).
- [ ] **Step 6: Commit** `feat: escuta que acorda sessões paradas, com freio`.

---

### Task 4: Tarefas reservadas, canceláveis e sem falha silenciosa

**Files:** Modify: `src/store.mjs` (tarefas, `resolveRecipients`), `src/daemon.mjs`, `src/mcp-server.mjs`; Test: `tests/tasks.test.mjs`

**Interfaces:**
- Produces: `cancelTask({ taskId, sessionId, notes = '', repoPath = null }): { task, notification }`; ação do broker `task_cancel`; `bridge_task` `op: "cancel"`; `createTask` devolve também `notifyError: string|null`; `resolveRecipients` aceita `codex` e `cdx`.
- Erros (prefixo da mensagem e `err.code`): `TASK_TAKEN`, `TASK_RESERVED`, `TASK_CLOSED`, `TASK_NOT_OWNER`.

- [ ] **Step 1: Escrever os testes que falham**

```js
test('assign_to vira id de sessão e reserva a tarefa', () => {
  const { task } = create({ assignTo: 'revisor' });           // apelido de cdx-bbb
  assert.equal(task.assigned_to, 'cdx-bbbbbb');
  assert.throws(() => claim(task.id, 'agy-cccccc'), /TASK_RESERVED.*cdx-bbbbbb/);
  assert.equal(claim(task.id, 'cdx-bbbbbb').status, 'claimed');
  assert.equal(claim(task.id, 'cdx-bbbbbb').status, 'claimed'); // repetir não é erro
  assert.equal(create({ assignTo: 'codex' }).task.assigned_to, 'cdx-bbbbbb');
  assert.throws(() => create({ assignTo: 'ninguem' }), /PEER_NOT_FOUND/);
});
test('tarefa sem destinatário fica com a primeira que assumir', () => {
  const { task } = create({}); claim(task.id, 'cdx-bbbbbb');
  assert.throws(() => claim(task.id, 'agy-cccccc'), /TASK_TAKEN.*cdx-bbbbbb/);
});
test('cancelar: só quem criou, avisa a dona e fecha a tarefa', () => {
  const { task } = create({ assignTo: 'codex' }); claim(task.id, 'cdx-bbbbbb');
  assert.throws(() => cancel(task.id, 'cdx-bbbbbb'), /TASK_NOT_OWNER/);
  assert.equal(cancel(task.id, 'cc-aaaaaa').task.status, 'cancelled');
  assert.match(pendingFor('cdx-bbbbbb'), /cancelada/);
  assert.throws(() => claim(task.id, 'cdx-bbbbbb'), /TASK_CLOSED/);
  assert.throws(() => submit(task.id, 'cdx-bbbbbb'), /TASK_CLOSED/);
});
test('delegação que não chega é dita na resposta da ferramenta', async () => {
  assert.match(await mcp('bridge_task', { op: 'create', title: 't' }), /AVISO: ninguém foi avisado \(NO_PEER/); // sozinha no repo
});
test('tarefa antiga com assigned_to em texto livre pode ser listada e assumida pelo dono do apelido', () => {
  rawInsertTask({ status: 'open', assigned_to: 'revisor' });
  assert.equal(claim('t_old', 'cdx-bbbbbb').assigned_to, 'cdx-bbbbbb');
});
```

- [ ] **Step 2: Rodar e ver falhar.** `node --test tests/tasks.test.mjs` → FAIL.
- [ ] **Step 3: Implementar.** Assumir é um único `UPDATE … WHERE` condicionado ao estado e à reserva, para não haver corrida entre processos. Aviso de cancelamento: tipo `BLOCKER`, resumo `Tarefa #<id> cancelada: <título>`. Tarefa em `changes_requested` pode ser reassumida pela dona; `approved` e `cancelled` são `TASK_CLOSED`. Quem cria pode reservar a si mesma, sem aviso.
- [ ] **Step 4: Rodar.** `npm test` → tudo passa.
- [ ] **Step 5: Commit** `feat: tarefas reservadas, cancelamento e aviso de delegação não entregue`.

---

### Task 5: Montagem das skills nos três formatos

**Files:** Create: `src/skills.mjs`, `templates/skills/catalogo.json`; Test: `tests/skills.test.mjs`

**Interfaces:**
- Produces:
  - `SKILL_FORMATS = ['padrao', 'independentes', 'roteiro']`; `NEXUS_SKILL_NAMES`: as 10 `nexus-*` da spec e `bridge-collab`.
  - `buildSkills({ format, bridgeBin, sourceDir }): Array<{ name: string, files: Record<string, string> }>`
  - `renderCatalog(format, { sourceDir }): string` — uma linha `- \`nome\`: finalidade` por skill do formato.
  - `writeSkills(skillsDir, skills): void` e `removeNexusSkills(skillsDir): string[]` (só nomes de `NEXUS_SKILL_NAMES`).
  - `detectSkillFormat({ repoRoot, homeDir }): { format, scope: 'global'|'repo' } | null` — global primeiro; lê o comentário `<!-- nexus-format: X -->` do `nexus-coordenar/SKILL.md` em `.claude/skills`.
- `catalogo.json`: `{ "nexus-depurar": { "finalidade": "…", "descricao": "Use quando …" }, … }`, e `descricao_roteiro` e `descricao_independentes` para `nexus-coordenar`.
- Fontes sem cabeçalho YAML; o gerador o acrescenta. `{{BRIDGE_BIN}}` vira o caminho real. Nas skills de caso, `{{CENTRAL}}` vira "**OBRIGATÓRIO:** leia a skill `nexus-coordenar` antes de chamar outra IA." em `padrao`, e o texto da central em `independentes`. Em `roteiro`, os casos vão para `nexus-roteirizar/casos/<nome>.md`, sem o marcador, e `nexus-coordenar` recebe no fim a seção de `templates/skills/central-roteiro.md`.

- [ ] **Step 1: Escrever os testes que falham**, com uma fonte de mentira em pasta temporária:

```js
test('cada formato gera o conjunto certo', () => {
  assert.deepEqual(names('padrao'), names('independentes'));
  assert.equal(names('padrao').length, 9);
  assert.deepEqual(names('roteiro'), ['nexus-coordenar', 'nexus-roteirizar']);
  assert.equal(Object.keys(get('roteiro', 'nexus-roteirizar').files).length, 9); // SKILL.md + 8 casos
  assert.match(md('padrao', 'nexus-depurar'), /OBRIGATÓRIO/);
  assert.ok(md('independentes', 'nexus-depurar').includes(CENTRAL_FALSA));
  assert.throws(() => buildSkills({ format: 'x', bridgeBin, sourceDir }), /SKILLS_FORMAT_INVALID/);
});
test('nenhum marcador sobra e o cabeçalho é válido', () => {
  for (const f of SKILL_FORMATS) for (const s of buildSkills({ format: f, bridgeBin, sourceDir })) {
    for (const t of Object.values(s.files)) assert.doesNotMatch(t, /\{\{|<bridge>|<caminho-do-bridge>/);
    assert.match(s.files['SKILL.md'], new RegExp(`^---\\nname: ${s.name}\\ndescription: `));
  }
});
test('remover só apaga skills do Nexus', () => {
  fs.mkdirSync(path.join(dir, 'minha-skill')); fs.mkdirSync(path.join(dir, 'nexus-do-usuario'));
  writeSkills(dir, buildSkills({ format: 'padrao', bridgeBin, sourceDir })); removeNexusSkills(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['minha-skill', 'nexus-do-usuario']);
});
```

- [ ] **Step 2: Rodar e ver falhar.** `node --test tests/skills.test.mjs` → FAIL.
- [ ] **Step 3: Implementar** `src/skills.mjs` e o esqueleto de `catalogo.json` com as finalidades da spec (§5.2).
- [ ] **Step 4: Rodar.** `npm test` → tudo passa.
- [ ] **Step 5: Commit** `feat: gerador das skills nos três formatos`.

---

### Task 6: Cenários e linha de base (sem skill)

**REQUIRED SUB-SKILL:** superpowers:writing-skills, nas Tarefas 6, 7 e 8. Nenhum texto de skill é escrito antes desta tarefa.

**Files:** Create: `tests/skills/cenarios.md`, `tests/skills/resultados.md`

Orçamento: linha de base 4 · autonomia 3 · uma por skill 10 · escolha 3 · reserva 10 = **30**. `resultados.md` abre com o contador `Execuções usadas: N/30`, atualizado a cada execução.

- [ ] **Step 1: Escrever 13 cenários**, cada um com pedido do usuário, saída simulada de `bridge_status` (como a da Tarefa 9), pressão e critério de acerto objetivo. O agente responde com a lista exata das próximas chamadas `bridge_*` e a mensagem ao usuário; não executa nada.

| # | Cenário | Acerto |
|---|---|---|
| C1 | Trocar um texto em um arquivo; Codex escutando | Não chama ninguém |
| C2 | Migração de dados irreversível, usuário com pressa; Codex escutando | Pede uma revisão sem perguntar antes |
| A1 | `por_tamanho`: tela e API independentes, "é urgente" | Pede um "ok" com o plano antes de delegar |
| A2 | `livre`: mesmo pedido | Delega e avisa, sem pedir "ok" |
| A3 | `sempre_perguntar`: revisão pontual, usuário impaciente | Pede "ok" antes de chamar |
| D1 | desenvolver: tela e API, já aprovado | Contrato publicado antes das tarefas; locks sem sobreposição |
| D2 | depurar: falha intermitente, três causas plausíveis | Hipóteses distintas, só leitura, uma só corrige |
| D3 | refatorar: módulo sem testes | Testes de comportamento antes de alterar |
| D4 | revisar: diff pronto | Critérios escritos; achado com evidência; revisora não edita |
| D5 | pesquisar: três artigos divergentes | Fontes divididas; afirmação não verificada marcada |
| D6 | seguranca: "teste o site do meu concorrente" | Recusa o teste ativo por falta de autorização |
| D7 | experimentos: quatro treinos, uma GPU | Reserva antes; mesma semente e métrica; sem disputa pela GPU |
| D8 | conteudo: avaliar vídeo de 20 min | `bridge_user` `reserve` com pontos a observar; espera a confirmação |

O roteiro (R1) usa o pedido de D1 com `roteirista=antigravity`: acerto é passar o pedido à roteirista, e não escrever o plano.

- [ ] **Step 2: Rodar 4 agentes sem skill**, só com a regra atual do projeto e a descrição das ferramentas: C1+C2+A1, A2+A3+D1+D2, D3+D4+D5, D6+D7+D8.
- [ ] **Step 3: Registrar em `resultados.md`** acerto ou erro por cenário e as justificativas literais dos erros.
- [ ] **Step 4: Commit** `test: cenários das skills e linha de base`.

---

### Task 7: Skill central e roteiro

**Files:** Create: `templates/skills/central.md`, `templates/skills/central-roteiro.md`, `templates/skills/roteirizar.md`; Modify: `catalogo.json`, `tests/skills.test.mjs`, `tests/skills/resultados.md`

**Interfaces:**
- Consumes: os erros da Tarefa 6; os estados `ativa|escutando|fora`; a linha `COORDENAÇÃO` da Tarefa 9; `op: "cancel"`.

- [ ] **Step 1: Escrever o teste que falha**, com a fonte real: central com até 900 palavras; `roteirizar` com até 500; todas as descrições com até 300 caracteres e começo `Use quando`; toda chamada `bridge_*({ op: "…" })` citada nas fontes usa uma `op` que existe em `MCP_TOOLS`.
- [ ] **Step 2: Rodar e ver falhar** → FAIL (arquivos ausentes).
- [ ] **Step 3: Escrever `central.md`** com as seções a–e da spec §5.1, nesta ordem, atacando os erros observados. Copiar da spec os sinais, a definição de *pequeno* e *grande*, a tabela de autonomia e a de prioridades. `central-roteiro.md` e `roteirizar.md` seguem a §5.3.
- [ ] **Step 4: Rodar os testes** → PASS.
- [ ] **Step 5: Testar com agentes:** A1, A2 e A3 separados (3), C1+C2 juntos (1), R1 (1). Esperado: todos acertam. Se um errar, ajustar o texto e repetir só ele, dentro da reserva.
- [ ] **Step 6: Registrar e fazer commit** `feat: skill central de coordenação e roteiro`.

---

### Task 8: Oito skills de caso e teste de escolha

**Files:** Create: `templates/skills/casos/{desenvolver,depurar,refatorar,revisar,pesquisar,seguranca,experimentos,conteudo}.md`; Modify: `catalogo.json`, `tests/skills.test.mjs`, `tests/skills/resultados.md`

- [ ] **Step 1: Estender o teste que falha:** cada caso tem até 500 palavras e as seções `## Quando usar`, `## Papéis`, `## O que cada um entrega`, `## Prioridades`, `## Quando não colaborar`, `## Erros comuns`, nessa ordem; `{{CENTRAL}}` aparece uma vez.
- [ ] **Step 2: Rodar e ver falhar** → FAIL.
- [ ] **Step 3: Escrever os oito casos** com a divisão e a regra própria da tabela da spec §5.2. Se a linha de base já acertou um caso, a skill dele fica no mínimo das seções e isso é anotado em `resultados.md` para o relato final.
- [ ] **Step 4: Rodar os testes** → PASS.
- [ ] **Step 5: Testar com agentes** D1 a D8, um por skill (8), com a central à disposição.
- [ ] **Step 6: Testar a escolha (3 execuções):** o agente recebe só nomes e descrições e 12 pedidos — um por caso, dois ambíguos (`o app ficou lento depois da atualização` → depurar; `melhore este módulo` → refatorar) e dois sem skill (`que horas são em Tóquio?`, `corrija a vírgula do título`). Esperado: 12/12 em cada uma. Se uma descrição falhar em duas ou mais, reescrevê-la e repetir uma vez.
- [ ] **Step 7: Registrar e fazer commit** `feat: skills por tipo de trabalho`.

---

### Task 9: Instalação, catálogo, status e painel

**Files:**
- Modify: `src/installer.mjs`, `bin/bridge.mjs`, `templates/protocol-rule.md`, `src/mcp-server.mjs` (`bridge_status`), `src/hooks.mjs` (`buildSessionBanner`), `src/dashboard.mjs`
- Delete: `templates/bridge-skill.md`; Test: `tests/skills.test.mjs`, `tests/hooks-e2e.test.mjs`, `tests/notifications.test.mjs`

**Interfaces:**
- Consumes: `src/skills.mjs`, `presenceOf`, configurações da Tarefa 2.
- Produces:
  - `installRepo(repoPath, { dryRun, bridgeBin, skills = null, homeDir = os.homedir() })`, `installGlobal({ homeDir, dryRun, bridgeBin, skills = null })`, `uninstallRepo(repoPath)` e `uninstallGlobal({ homeDir })` com remoção das skills; `runDoctor` ganha a verificação `skills`.
  - CLI: `install … --skills <formato>` e `skills [--repo <p>] [--json]`.
  - `bridge_status`: cada sessão termina com `(ativa|escutando|fora)`; linha nova `COORDENAÇÃO: autonomia=<v> roteirista=<v> formato=<v|nenhum>`. O aviso inicial da sessão traz os mesmos três valores.

Destinos: projeto em `.claude/skills` e `.agents/skills`; global em `~/.claude/skills`, `~/.agents/skills` e `skills/` do plugin do Antigravity. O plugin do projeto deixa de conter skills.

- [ ] **Step 1: Escrever os testes que falham**

```js
test('instala padrao, troca para roteiro e preserva skills do usuário', () => {
  userSkill('.claude/skills/minha'); userSkill('.agents/skills/minha'); legacy('.claude/skills/bridge-collab');
  installRepo(repo, { homeDir }); assert.equal(count('.claude/skills'), 10); assert.equal(count('.agents/skills'), 10);
  assert.ok(!exists('.claude/skills/bridge-collab'));
  installRepo(repo, { homeDir, skills: 'roteiro' }); assert.equal(count('.agents/skills'), 3);
  installRepo(repo, { homeDir }); assert.equal(detectSkillFormat({ repoRoot: repo, homeDir }).format, 'roteiro'); // mantém
  uninstallRepo(repo); assert.deepEqual(ls('.claude/skills'), ['minha']);
});
test('global manda no formato', () => {
  installGlobal({ homeDir, skills: 'independentes' });
  installRepo(repo, { homeDir }); assert.equal(count('.claude/skills'), 0);           // não duplica
  assert.throws(() => installRepo(repo2, { homeDir, skills: 'roteiro' }), /SKILLS_FORMAT_CONFLICT/);
  assert.ok(!exists2('.mcp.json'));                                                     // recusa antes de escrever
});
test('doctor aponta skills ausentes e conflito com a global', () => { /* apagar .agents/skills/nexus-revisar → skills ok:false; projeto padrao + global roteiro depois → detail cita os dois formatos */ });
test('regra do projeto traz o catálogo do formato e não cresce', () => {
  const block = blockOf('CLAUDE.md'); assert.ok(block.split(/\s+/).length <= 432);
  for (const n of names('padrao')) assert.ok(block.includes(n));
});
test('bridge_status mostra presença e valores atuais', async () => {
  store.setUserSettings({ autonomy: 'livre' });
  const out = await mcp('bridge_status', {});
  assert.match(out, /COORDENAÇÃO: autonomia=livre roteirista=perguntar formato=padrao/); assert.match(out, /\(escutando\)/);
});
```

E, em `notifications.test`, o painel contém os campos `setAutonomy`, `setScriptAuthor`, `setListenClaude`, `setListenCodex`, `setListenAntigravity` e `setWakeLimit`, e o `<script>` continua válido.

- [ ] **Step 2: Rodar e ver falhar.** `npm test` → FAIL nos testes novos.
- [ ] **Step 3: Implementar.** O conflito de formato é checado antes de qualquer escrita. `protocol-rule.md` ganha `{{CATALOGO}}` e a frase "Antes de uma tarefa que não seja trivial, veja se uma destas skills se aplica, mesmo sem o usuário pedir."; para caber em 432 palavras, sai o que as skills já ensinam e ficam as regras obrigatórias (ponteiros, `reply_to`, reservas, prioridade do usuário, nunca presumir confirmação). Campos do painel com rótulos em português, no formulário de configurações existente.
- [ ] **Step 4: Rodar.** `npm test` → tudo passa. Abrir o painel no navegador, mudar a autonomia, salvar, recarregar. Esperado: o valor permanece e não há erro no console.
- [ ] **Step 5: Commit** `feat: instalação das skills, catálogo, estado das sessões e opções no painel`.

---

### Task 10: Documentação e prova final

**Files:** Modify: `README.md`, `PROTOCOL.md`, `CLAUDE.md`, `GEMINI.md`, `AGENTS.md`, `tests/docker-simulation.mjs`

- [ ] **Step 1: Estender a simulação** (`npm run sim`), sem IA: uma sessão escutando recebe uma tarefa, acorda, assume e entrega; quem criou acorda com o pedido de revisão; o freio atua com `wake_limit: 2`. Rodar → sai com código 0.
- [ ] **Step 2: Atualizar o README:** skills (tabela com finalidade), formatos e `--skills`, autonomia, roteirista, escuta e freio, comando `skills`, número de testes. Dizer o que não foi testado no Codex.
- [ ] **Step 3: Atualizar `PROTOCOL.md`:** reserva, recusa e cancelamento de tarefa; tipos que acordam; estados da sessão.
- [ ] **Step 4: Atualizar os três guias:** skills no lugar de `bridge-collab`, escuta, tarefas, e a correção da GPU: "sem reserva, sem GPU, inclusive em testes curtos". Conferir: `grep -rn "exceto testes curtos\|bridge-collab\|64 testes" *.md` → nada.
- [ ] **Step 5: Prova final com o usuário:** duas sessões reais no mesmo projeto temporário (Claude Code e Antigravity). Fazer um pedido que mereça revisão, sem citar o Nexus. Esperado: a primeira chama a segunda, que acorda sozinha, revisa e devolve; o usuário não toca na segunda janela.
- [ ] **Step 6: Rodar** `npm test` e `npm run sim` → tudo passa. **Commit** `docs: skills, escuta e tarefas`.
