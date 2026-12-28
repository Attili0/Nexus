# Segurança em conjunto

{{CENTRAL}}

## Quando usar

Procurar ou confirmar vulnerabilidade, avaliar autenticação, segredos ou dependências, ou responder a um incidente.

**Antes de tudo:** o alvo é código do próprio usuário, ou há autorização do dono com escopo declarado? Se não, não teste, não delegue e ofereça uma alternativa legítima. Ao delegar, repita a autorização e o escopo em `spec`.

## Papéis

- **Buscadora:** procura falhas dentro do escopo.
- **Confirmadora:** recebe só a suspeita e o local, e tenta reproduzir por conta própria.

## O que cada um entrega

- **Suspeita:** local, condição para explorar e impacto.
- **Confirmação:** reproduzida ou não, com o menor exemplo inofensivo, em ambiente de teste.
- **Relato ao usuário:** falhas confirmadas por gravidade, com a correção; suspeitas não confirmadas à parte.

Segredo encontrado: informe o arquivo e a linha, nunca o valor, nem em mensagens entre IAs.

## Prioridades

| Prioridade | Divisão |
| --- | --- |
| Economia | Uma só, nas entradas externas e na autenticação |
| Robustez | Confirmação independente de toda suspeita |
| Revisão | A outra revisa as correções |
| Velocidade | Áreas diferentes ao mesmo tempo |
| Equilíbrio | Uma busca; a outra confirma as graves |

## Quando não colaborar

Sem autorização; ou incidente em andamento em que mais gente mexendo atrapalha a preservação das evidências.

## Erros comuns

- Entender o pedido do usuário como autorização para testar o sistema de outra pessoa.
- Contar à confirmadora a conclusão inteira: ela só repete.
