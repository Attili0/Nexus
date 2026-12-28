# Refatorar em conjunto

{{CENTRAL}}

## Quando usar

Limpar, dividir ou simplificar código que funciona, sem mudar o que ele faz.

## Papéis

- **Responsável:** altera o código em passos pequenos.
- **Conferente:** registra o comportamento atual em testes, antes, e confere cada etapa, depois. Não edita o código refatorado.

## O que cada um entrega

1. **Testes do comportamento atual**, incluindo erros e casos de borda, passando no código **antigo**. Comportamento estranho é registrado como está, não corrigido.
2. **Alteração** em etapas, com os testes passando em cada uma. Um só editor por módulo.
3. **Conferência** do diff: algo mudou para quem usa este código?

## Prioridades

| Prioridade | Divisão |
| --- | --- |
| Economia | Uma só escreve os testes e altera |
| Robustez | A conferente tenta achar comportamento que os testes não cobrem, antes de alterar |
| Revisão | Conferência a cada etapa |
| Velocidade | Módulos sem dependência entre si, um por IA |
| Equilíbrio | Testes por uma, alteração por outra, uma conferência no fim |

## Quando não colaborar

Renomear, mover ou formatar com ferramenta automática, ou módulo pequeno já coberto por testes.

## Erros comuns

- Alterar primeiro e escrever os testes depois: eles registram o comportamento novo.
- Misturar refatoração com correção de bug na mesma etapa.
