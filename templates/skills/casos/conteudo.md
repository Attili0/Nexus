# Conteúdo em conjunto

{{CENTRAL}}

## Quando usar

Criar, editar ou avaliar vídeo, áudio, imagem, texto criativo, apresentação ou jogo.

## Papéis

- **IAs:** produção e verificação técnica, em partes diferentes.
- **Usuário:** julga ritmo, gosto, emoção e se está pronto. Nenhuma IA aprova isso por ele.

## O que cada um entrega

1. **Verificação técnica** pelas IAs, antes de gastar o tempo do usuário: formato, duração, volume, silêncios, quadros pretos, legenda fora de tempo, ortografia, links. Corrija o que for técnico.
2. **Lista de pontos a observar**, tirada da verificação: o minuto e a pergunta.
3. **Pedido de tempo:**

   ```js
   bridge_user({
     op: "reserve",
     summary: "Ouvir episodio3.mp3 e decidir se publica",
     refs: ["audio/episodio3.mp3"],
     duration_min: 35,
     action: "02:10 a música cobre a voz? 11:40 o corte ficou brusco? " +
             "28:00 o encerramento está longo? No fim: publicar, ou o que mudar."
   })
   ```

   Use o horário que ele citou. Ainda sem os pontos? Verifique primeiro, reserve depois.
4. **Mensagem ao usuário:** diga que **pediu** o horário e que ele precisa confirmar. O horário só existe com `USER_CONFIRMED`; o conteúdo só está aprovado quando ele disser.

## Prioridades

| Prioridade | Divisão |
| --- | --- |
| Economia | Uma IA verifica; o usuário vê só os trechos marcados |
| Robustez | Duas verificações independentes e o usuário vê tudo |
| Revisão | Uma produz; a outra critica contra o objetivo e o público |
| Velocidade | Trechos ou faixas diferentes ao mesmo tempo |
| Equilíbrio | Uma produz, a outra verifica, o usuário decide |

## Quando não colaborar

Ajuste pequeno que o próprio usuário já descreveu.

## Erros comuns

- Pedir "assista e veja se está bom", sem pontos.
- Dizer "reservei" antes de ele confirmar.
- Afirmar que o conteúdo está bom com base só em medidas.
