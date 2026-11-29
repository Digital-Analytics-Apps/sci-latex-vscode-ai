# Arquitetura, estado e transações

## Modelo mental

CodeMirror 6 é modular. `@codemirror/state` representa documento, seleção e configuração; `@codemirror/view` apresenta o estado no DOM e converte ações do usuário em atualizações. Comandos, linguagens, histórico, busca, lint e autocomplete são compostos por extensões/pacotes.

A separação é intencional: o núcleo é pequeno e extensível, mas uma configuração funcional exige escolher os pacotes/recursos necessários. O pacote `codemirror` oferece `basicSetup` e `minimalSetup`; `basicSetup` é conveniente, mas não é uma configuração detalhadamente customizável. Para controle fino, compor as extensões explicitamente.

## Estado imutável

`EditorState` é uma estrutura persistente e imutável. Uma transação cria um novo estado sem modificar o anterior. Não mutar `state`, `state.doc` ou objetos internos. O documento é representado por `Text`, uma estrutura em árvore que permite acesso por offset e linha e atualizações com compartilhamento estrutural.

Seleção pode conter múltiplas ranges. Para operações que devem funcionar em todas elas, avaliar `changeByRange` em vez de manipular apenas `selection.main`.

## Offsets

O guia oficial especifica offsets em unidades de código UTF-16. Quebras de linha contam como uma unidade no modelo de posições, e linhas são numeradas a partir de 1. Isso importa para:

- converter posições de diagnósticos/compilador;
- mapear cursor e seleção através de alterações;
- interoperar com APIs que usam code points, bytes UTF-8 ou colunas de linha;
- mapear posições em LaTeX e em mensagens do backend.

Não misturar byte offset, Unicode code point, grapheme cluster e CodeMirror document offset sem conversão explícita.

## Transações

Transações podem combinar alterações do documento, seleção, scroll, annotations, effects e reconfiguração. Em uma lista de specs combinadas, as mudanças normalmente se referem ao documento inicial, salvo `sequential`. Posições de seleção/effects referem-se ao documento resultante das mudanças pertinentes.

- `dispatch` é o caminho normal para atualizar a view.
- `changeFilter` pode bloquear partes das mudanças.
- `transactionFilter` pode alterar/substituir specs e deve ser usado com cuidado.
- `transactionExtender` adiciona annotations/effects sem alterar changes/selection.

Não usar filtros como lugar genérico para lógica de negócio ou autorização do SCIA. Autorização e integridade precisam ser garantidas no backend.

## Configuração

- `Facet`: ponto de extensão/composição de valores, com regra de combinação e precedência.
- `StateField`: estado derivado e imutável atualizado por transações.
- `StateEffect`: evento/efeito tipado que pode alterar campos de estado.
- `Compartment`: permite substituir/reconfigurar uma parte da configuração.
- `Prec`: controla precedência de extensões em pontos em que a ordem importa.

Use compartments para trocar idioma, tema ou modo de edição sem reconstruir toda a view, quando isso fizer sentido no código e na versão usada.

## Reset vs atualização

`EditorView.setState` substitui o estado, redesenha o documento e reinicializa plugins. Para alterações normais, usar `dispatch`. Criar estado novo quando realmente se troca o documento/sessão e se deseja descartar estado anterior como histórico local — coordenando isso com a sessão colaborativa e o ciclo de vida React.

## Fontes

- System Guide: https://codemirror.net/docs/guide/
- Reference Manual: https://codemirror.net/docs/ref/
- Manual fornecido: seção `@codemirror/state`.
