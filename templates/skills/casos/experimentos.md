# Experimentos em conjunto

{{CENTRAL}}

## Quando usar

Treinar ou avaliar modelos, comparar configurações, medir desempenho ou rodar carga longa de GPU, RAM ou CPU.

## Papéis

- **Responsável:** fixa as condições, reserva a máquina e compara.
- **Executora:** roda configurações, **se houver máquina livre para ela**.
- **Analista:** confere os números, sem usar GPU.

Uma GPU roda um treino por vez: com uma só, uma IA roda tudo em sequência e a outra prepara scripts ou analisa.

## O que cada um entrega

1. **Ficha do experimento**, escrita antes de rodar:

   ```
   O que varia: <só isto>
   Fixo: semente <n>; dados <versão e divisão>; épocas <n>; commit <hash>
   Métrica: <qual, medida em quê>; decide a favor de <critério>
   Saída: <pasta por configuração>
   ```

2. **Reserva:** `bridge_resource` com `reserve` (tempo total mais folga), `activate` (use o `CUDA_VISIBLE_DEVICES` devolvido) e `release` ao terminar. Vale para teste curto.
3. **Resultados** por configuração: métrica, tempo, pico de memória e falhas.
4. **Conclusão** com a diferença e o que ela não prova. Uma semente só não separa ganho pequeno de sorte: diga isso.

## Prioridades

| Prioridade | Divisão |
| --- | --- |
| Economia | Rodadas curtas para descartar as piores; depois a completa |
| Robustez | Três sementes; a outra confere a ficha antes de rodar |
| Revisão | A analista refaz a comparação a partir das saídas |
| Velocidade | Uma GPU por IA, quando houver mais de uma |
| Equilíbrio | Sequência em uma GPU; a outra IA analisa |

## Quando não colaborar

Uma rodada só, ou máquina ocupada: entre na agenda em vez de disputar.

## Erros comuns

- Mudar duas coisas entre configurações.
- Usar os dados de teste para escolher a configuração.
- Segurar a reserva enquanto analisa.
