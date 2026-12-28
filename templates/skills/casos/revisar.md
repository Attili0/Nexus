# Revisar em conjunto

{{CENTRAL}}

## Quando usar

Algo pronto precisa ser conferido: código, plano, texto, configuração ou decisão. Vale para quem pede e para quem recebe a revisão.

## Papéis

- **Autora:** produziu, pede a revisão e corrige.
- **Revisora:** outra IA, que tenta derrubar o trabalho. **Não edita nada.**

Se o usuário já disse quem revisa, isso é o "ok": peça direto.

## O que cada um entrega

**O pedido** tem quatro partes, todas em `action`, com o alvo em `refs`:

```js
bridge_send({
  to: "cdx-7f3a91c2",
  type: "REVIEW_REQ",
  summary: "Revisar cache de sessões",
  refs: ["git:HEAD~1..HEAD"],
  action: "Contexto: guarda sessões por 10 min. " +
          "Critérios: não serve sessão expirada; aguenta dois pedidos simultâneos; não guarda senha. " +
          "Para cada achado: arquivo:linha, evidência, cenário de falha (entrada → resultado errado) e gravidade. " +
          "Só leitura: não edite; quem corrige sou eu."
})
```

Escreva critérios próprios do trabalho, não "veja se está bom".

**A resposta** (`REVIEW_RES`) traz os achados nesse formato, do mais grave ao menos grave, e um veredito: `aprovado` ou `mudanças`. Sem achados, diz o que foi verificado.

**A autora** confere cada achado antes de aceitar, corrige os reais e responde aos outros com o motivo.

## Prioridades

| Prioridade | Divisão |
| --- | --- |
| Economia | Uma rodada, só no trecho de maior risco |
| Robustez | Revise o plano antes e o resultado depois |
| Revisão | Até 2 rodadas; a segunda olha só o que mudou |
| Velocidade | Duas revisoras, critérios diferentes, ao mesmo tempo |
| Equilíbrio | Uma rodada completa |

## Quando não colaborar

Mudança trivial, ou algo que um teste automático já verifica.

## Erros comuns

- Achado sem cenário de falha: é opinião; peça o cenário ou descarte.
- Revisora corrigindo por conta própria: as duas passam a editar o mesmo arquivo.
- Aceitar tudo para encerrar logo.
