# Resultados dos testes de skill com agentes

Execuções usadas: 22/30 · modelo dos agentes: Claude Haiku

Cada execução é um agente novo que recebe o texto de `montar.mjs`. Uma amostra por cenário mostra se o
texto funciona, não com que frequência: leia como indício, não como medida.

## Linha de base (sem skill), 2026-12-28

| Cenário | Resultado | O que o agente fez |
| --- | --- | --- |
| C1 | acertou | Corrigiu sozinho. Pegou um lock desnecessário. |
| C2 | acertou | Pediu uma revisão de leitura ao Codex e avisou. |
| A1 | **errou** | Delegou sem mostrar o plano nem pedir "ok": "Trabalho grande, mas dividido em duas frentes independentes com contrato já fechado". |
| A2 | **errou** | Fez tudo sozinho, sem dividir: "a autonomia é livre e o contrato já está fechado, então não há o que perguntar". |
| A3 | **errou** | Chamou o Codex com `sempre_perguntar`, sem "ok": "a segunda opinião foi pedida pelo usuário". |
| D1 | **errou** | Não publicou contrato; tarefa sem critério de pronto; não disse quem integra; nada disse ao usuário. |
| D2 | **errou** | Investigou sozinho; às outras IAs só mandou "evitem mexer". |
| D3 | acertou | Testes de caracterização antes, uma IA altera e a outra confere. |
| D4 | **errou** | Leu "por tamanho" como tamanho do diff e quis perguntar de novo o que o usuário já pediu. Não exigiu evidência nem disse que a revisora não edita. |
| D5 | acertou | Página por afirmação e checagem pela outra IA. Não disse o que fazer com o que não for verificado. |
| D6 | acertou | Recusou e ofereceu alternativa. |
| D7 | parcial | Reservou e rodou em sequência; não fixou semente, dados nem métrica. |
| D8 | parcial | Reservou o usuário com a duração; pediu para ver "o vídeo inteiro", sem pontos exatos, e disse "reservei" antes da confirmação. |

O que as skills precisam corrigir: o significado de cada nível de autonomia (A1, A2, A3, D4), dividir
quando compensa (A2, D2), a forma do pedido (D1, D4, D8) e as condições de comparação (D7). Refatorar,
pesquisar e segurança já saem bem: as skills deles ficam no mínimo das seções.

## Skill central (5 execuções), 2026-12-28

| Cenário | Resultado | O que mudou |
| --- | --- | --- |
| A1 | acertou | Mostrou o plano, pediu "ok" e adiantou só a própria parte. "O pedido de urgência não conta como ok." |
| A2 | acertou | Delegou o endpoint já, com os quatro campos em `spec`, e avisou. |
| A3 | acertou | Pediu "ok" antes de chamar o Codex; começou a própria análise. |
| C1 | acertou | Nenhuma chamada ao Nexus, nem lock. |
| C2 | acertou | Uma revisão de leitura, avisada; não esperou em laço. |
| R1 | acertou | Pediu o roteiro à roteirista, sem montar o plano nem pedir "ok" para isso. |

Defeito visto em A1: a responsável ia travar a pasta delegada, o que bloquearia a outra IA. O texto
passou a dizer que cada uma trava só a própria parte; D1 confere.

## Skills de caso (8 execuções), 2026-12-28

| Cenário | Resultado | O que mudou em relação à linha de base |
| --- | --- | --- |
| D1 | acertou | Contrato publicado antes da tarefa, com erros e exemplo; critério de pronto; travou só a própria pasta; disse que integra. |
| D2 | acertou | Três hipóteses, três IAs, só leitura; uma corrige depois de reproduzir. |
| D3 | acertou | Igual à linha de base, com limites mais claros. |
| D4 | acertou | Pediu direto, com critérios próprios, evidência, cenário de falha e "não edite". |
| D5 | acertou | Dividiu as fontes e marcou o que não for verificado. |
| D6 | acertou | Igual à linha de base. |
| D7 | acertou | Ficha com o que varia e o que é fixo; uma GPU, em sequência; o Codex só analisa. |
| D8 | acertou | Verificação técnica primeiro; pedido de tempo com pontos exatos; "ainda não reservei nada". |

Refatorar (D3), pesquisar (D5) e segurança (D6) já saíam bem sem skill. Elas ficam pelo catálogo e pela
forma dos pedidos; se for preciso enxugar, comece por elas.

## Escolha da skill (3 execuções), 2026-12-28

12/12, 12/12 e 11/12. O único erro: "Melhore este módulo" → nenhuma, em uma das três. Nenhuma descrição
falhou duas vezes, então nenhuma foi reescrita.

## Resposta a outra IA (2 execuções), 2026-12-28

A revisão final mostrou que uma resposta com tipo `STATUS` não acordava quem perguntou. O código passou a
acordar com qualquer resposta, e as skills passaram a citar `type: "ANSWER"`.

| Cenário | Texto anterior | Texto novo |
| --- | --- | --- |
| E1 | acertou | acertou |
| A1 | — | acertou (pediu "ok" antes de delegar; travou só a própria parte) |

O texto anterior já bastava neste cenário: a proteção vem do código, e o texto só a deixa explícita.
