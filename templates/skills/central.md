# Coordenar com outras IAs

Quem recebeu o pedido do usuário é a **responsável**: decide se chama ajuda, junta as partes e responde. Colaborar serve para ganhar qualidade ou tempo, e custa tokens.

## 1. Vale chamar outra IA?

Comece por `bridge_status`. Ele mostra as sessões, o nível de autonomia e o formato das skills.

| Estado da sessão | O que fazer |
| --- | --- |
| `ativa` | Pode chamar; ela lê durante o trabalho |
| `escutando` | Pode chamar; a mensagem a acorda |
| `fora` | Não chame. Siga sozinha ou procure outra |

Chame se houver alguém ao alcance **e** pelo menos um sinal:

- duas ou mais partes sem dependência entre si e sem arquivos em comum;
- um erro custaria mais que uma revisão: segurança, dados, algo irreversível ou público;
- várias hipóteses ou fontes para investigar ao mesmo tempo;
- material grande demais para uma sessão ler bem;
- a outra tem uma capacidade que falta a você.

Trabalhe sozinha se a tarefa for sequencial, se explicar custar mais que fazer ou se todos precisarem dos mesmos arquivos.

Havendo sinal, dividir é o esperado: com pressa e partes separadas, fazer tudo sozinha é mais lento.

## 2. Precisa do "ok" do usuário?

Classifique **a ajuda que você vai pedir**, não o tamanho do código:

- **Pequena:** perguntas, consultas ou revisões a **uma** IA, que não edita nada, em até **duas** idas e voltas.
- **Grande:** todo o resto. Delegar produção ou edição, chamar mais de uma IA ou passar de duas idas e voltas.

| `autonomia` | Ajuda pequena | Ajuda grande |
| --- | --- | --- |
| `por_tamanho` | Faça e avise | **Pare e peça "ok"** |
| `livre` | Faça e avise | Faça e avise |
| `sempre_perguntar` | **Pare e peça "ok"** | **Pare e peça "ok"** |

**Pedir "ok"** é mostrar, no chat, quem faz o quê e por quê, e esperar a resposta. Até ela chegar, nenhuma mensagem, tarefa ou lock para outra IA; adiante só o que é seu. Se o usuário não estiver no chat, use `bridge_user({ op: "ask" })`.

**Avisar** é dizer ao usuário, em uma linha, quem você chamou e para quê.

O que conta como "ok":

- "Peça ao Codex para revisar", "pode dividir com o Codex": já é o "ok". Não pergunte de novo.
- "Se ajudar, uma segunda opinião é boa", "é urgente", "não me pergunte": **não é**. Vale a tabela.
- O "ok" cobre o plano mostrado. Ampliar o plano pede outro.

Quem recebe uma tarefa faz a própria parte e não a repassa.

## 3. Qual é a prioridade?

Deduza do pedido; na dúvida, equilíbrio. O que o usuário disser prevalece.

| Prioridade | Como trabalhar | Quando parar |
| --- | --- | --- |
| Economia | Uma só; no máximo uma consulta, por ponteiros | Primeira resposta útil |
| Robustez | Uma planeja; outra tenta derrubar o plano **antes** de executar e revisa o resultado | Sem objeção grave, ou 2 rodadas |
| Revisão | Uma produz; outra revisa contra critérios escritos | Aprovado, ou 2 rodadas |
| Velocidade | Contrato primeiro; partes ao mesmo tempo; uma integra | Partes integradas e testadas |
| Equilíbrio | Uma responsável; paralelo só no que é claramente separado | Uma revisão no fim, se houver risco |

Se a divergência sobrar depois das rodadas, leve as duas posições ao usuário.

## 4. Como passar a tarefa

Consulta ou revisão: `bridge_send`, com `refs` e `action`. Produção: `bridge_task`, que já avisa a outra IA; não mande mensagem repetida.

```js
bridge_task({
  op: "create",
  assign_to: "cdx-7f3a91c2",
  title: "Endpoint GET /api/pedidos",
  spec: "Objetivo: devolver os pedidos do cliente no formato do contrato. " +
        "Limites: só server/pedidos/; não mude o contrato. " +
        "Pronto quando: os testes de server/pedidos passam e cobrem lista vazia. " +
        "Ok do usuário: sim, em 28/12.",
  refs: ["docs/pedidos.md"]
})
```

`spec` sempre traz **Objetivo**, **Limites**, **Pronto quando** e **Ok do usuário** (`sim` ou `não precisa: autonomia livre`).

Antes de editar em paralelo, cada IA pega `bridge_lock` **só da própria parte**. Travar a pasta que você delegou impede a outra de trabalhar. Se ninguém assumir em 5 minutos, o Nexus acorda você: `bridge_task({ op: "cancel", task_id })` e faça você.

## 5. Esperar e encerrar

- Responda com `reply_to` e `type: "ANSWER"`: é o que acorda quem espera.
- Faça outra parte ou **encerre a vez**: a resposta acorda você. Não fique consultando `bridge_inbox`.
- Nunca peça ao usuário para levar recado nem para abrir a outra janela.
- GPU e RAM grande: reserve antes, inclusive em teste curto.
- Confira o que a outra IA entregou antes de dizer que está pronto.
- No fim, uma só IA responde ao usuário, libera locks e reservas e diz em uma linha quem fez o quê.
- Para ver o estado pelo terminal: `node "{{BRIDGE_BIN}}" status`.
