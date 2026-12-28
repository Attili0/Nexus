# Depurar em conjunto

{{CENTRAL}}

## Quando usar

Erro, falha intermitente, lentidão ou travamento cuja causa ainda não é conhecida, com mais de uma explicação plausível.

## Papéis

- **Responsável:** lista as hipóteses, fica com uma, junta as evidências e **é a única que corrige**.
- **Investigadoras:** cada uma recebe uma hipótese diferente e só lê, mede e reproduz.

## O que cada um entrega

1. **Hipóteses:** uma por IA ao alcance, cada uma com o que a confirmaria e o que a derrubaria.
2. **Pedido de investigação**, um por hipótese:

   > Hipótese: a fila entrega a mensagem duas vezes. Confirma: o mesmo `job_id` aparece duas vezes no log. Derruba: ids sempre únicos em 50 execuções. Só leitura: não corrija nem mude arquivos do projeto. Responda com a evidência (`arquivo:linha`, trecho de log, comando usado).

3. **Resposta:** `confirmada`, `derrubada` ou `sem conclusão`, com a evidência.
4. **Causa reproduzida:** um teste ou comando que falha por causa dela. Antes disso, ninguém altera o código.
5. **Correção:** feita pela responsável, com o teste do passo 4 passando.

Reprodução que grava dados ou usa a mesma porta: combine quem roda, ou use pastas e portas separadas.

## Prioridades

| Prioridade | Divisão |
| --- | --- |
| Economia | Uma só, da hipótese mais barata de testar para a mais cara |
| Robustez | Outra tenta derrubar a causa encontrada antes da correção |
| Revisão | Outra confere a correção e o teste |
| Velocidade | Todas as hipóteses ao mesmo tempo; a primeira confirmada encerra as outras |
| Equilíbrio | Hipóteses divididas; uma corrige |

## Quando não colaborar

A mensagem de erro já aponta a linha, ou só há uma hipótese. Investigue sozinha.

## Erros comuns

- Mandar todas procurarem "o bug": repetem o mesmo caminho.
- Corrigir uma suspeita sem reproduzir a causa.
- Continuar investigando depois que outra já confirmou: avise com `STATUS` para as demais pararem.
