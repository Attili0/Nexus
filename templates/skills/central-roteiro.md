## 6. Roteiro

Neste projeto, trabalho dividido segue um roteiro escrito pela IA que o usuário escolheu, a `roteirista` de `bridge_status`.

1. Decida pela seção 1 se vale colaborar. Se não valer, trabalhe sozinha.
2. Valendo, **peça o roteiro antes de montar qualquer plano**: `bridge_send` à roteirista, `type: "QUESTION"`, com o pedido do usuário, a prioridade e as `refs`. Isso é ajuda pequena.
   - A roteirista é você: use `nexus-roteirizar`.
   - `roteirista=perguntar`: pergunte ao usuário quem escreve.
   - A escolhida está `fora`: avise o usuário e pergunte quem a substitui.
3. O roteiro chega como caminho de arquivo. Mostre um resumo ao usuário e peça o "ok" conforme a seção 2.
4. Aprovado, **você** cria uma tarefa por parte, cada uma com `refs` só do seu trecho do roteiro, acompanha, integra e responde.
