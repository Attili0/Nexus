# Escrever o roteiro

Você planeja; quem pediu o roteiro coordena. Não crie tarefas nem chame outras IAs: seu papel termina ao devolver o arquivo, a menos que o roteiro lhe dê uma parte.

## Passos

1. Leia o pedido e as `refs`. Escolha os casos que se aplicam e leia **só esses** em `casos/`: desenvolver, depurar, refatorar, revisar, pesquisar, seguranca, experimentos, conteudo.
2. Veja em `bridge_status` quem está `ativa` ou `escutando`. Só dê partes a elas.
3. Escreva `.agent-bridge/roteiros/<data>-<assunto>.md` no modelo abaixo.
4. Devolva o caminho com `bridge_send`, `type: "ANSWER"`, `reply_to` e um resumo de uma linha. Se foi o usuário quem pediu, mostre o roteiro a ele.

## Modelo

```markdown
# <Assunto>

Objetivo: <resultado que o usuário vai ver>
Prioridade: <economia | robustez | revisão | velocidade | equilíbrio>
Responsável: <sessão que recebeu o pedido>

## Parte 1: <nome>
- Quem: <session_id>
- Entrega: <arquivo ou resposta>
- Limites: <pastas que pode editar; o que não tocar>
- Pronto quando: <verificação com resultado observável>
- Depende de: <partes, ou "nada">

## Conferência
- <quem confere o quê, em que momento>

## Dúvidas para o usuário
- <só o que muda o plano; ou "nenhuma">
```

## Regras

- Partes ao mesmo tempo não têm arquivos em comum. Se tiverem, junte-as ou ponha em sequência.
- O contrato entre as partes (formato de dados, nomes, assinaturas) entra no roteiro, antes delas.
- Use o menor número de partes que resolve. Uma parte só é um roteiro válido.
- Quem produz uma parte não é quem a confere.
- GPU e RAM: diga qual parte reserva o quê. Tempo do usuário: diga quando e para observar o quê.
