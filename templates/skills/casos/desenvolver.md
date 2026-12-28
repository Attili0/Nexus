# Desenvolver em conjunto

{{CENTRAL}}

## Quando usar

Funcionalidade, tela, API, integração ou protótipo novo, quando o trabalho cabe em partes com pastas próprias.

## Papéis

- **Responsável** (quem recebeu o pedido): escreve o contrato, faz uma parte e **integra**.
- **Construtora:** faz uma parte, só na pasta dela.
- **Revisora:** opcional; confere o resultado integrado.

## O que cada um entrega

Siga esta ordem. Ninguém começa uma parte antes do passo 2.

1. **Partes:** uma pasta para cada IA, sem arquivo em comum. Arquivo que as duas precisam mudar fica com a responsável.
2. **Contrato publicado:** o que liga as partes, com nomes, formatos, erros e um exemplo:

   ```js
   bridge_context({
     op: "set",
     key: "contract:pedidos",
     value: "GET /api/pedidos?cliente=<id> → 200 {itens:[{id,total}]}; sem pedidos → itens:[]; cliente inválido → 400 {erro}"
   })
   ```

   Se o contrato já existe em um arquivo, aponte para ele em `value`.
3. **Tarefa** com `assign_to`, a chave do contrato em `spec` e "Pronto quando" verificável por teste.
4. **Sua parte**, com lock só dela, usando dados de exemplo no formato do contrato.
5. **Integração:** a responsável junta, troca os dados de exemplo pelos reais e roda os testes do conjunto.

Na mensagem ao usuário, diga quem faz cada parte e que você integra.

Mudou o contrato? Atualize a chave e mande `CONTRACT_SYNC` antes de mudar o código.

## Prioridades

| Prioridade | Divisão |
| --- | --- |
| Economia | Uma só constrói |
| Robustez | A outra tenta derrubar o contrato antes de alguém codificar e revisa no fim |
| Revisão | Uma constrói; a outra revisa contra os critérios de pronto |
| Velocidade | Partes ao mesmo tempo, logo após o contrato |
| Equilíbrio | Paralelo só no que tem pasta própria; revisão no fim se houver risco |

## Quando não colaborar

Mudança em um arquivo só, partes que dependem uma da outra em sequência, ou contrato que ainda vai mudar muito: faça um esboço sozinha primeiro.

## Erros comuns

- Criar a tarefa e combinar o formato depois.
- Descrever a tarefa como "o outro lado", sem limites nem critério de pronto.
- Dar por pronto quando cada parte passa isolada, sem testar o conjunto.
