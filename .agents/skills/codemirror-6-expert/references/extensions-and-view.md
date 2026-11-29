# Extensões, View e renderização

## EditorView

`EditorView` representa a interface. Recebe um `EditorState` e é montado em um elemento. Atualizações normais passam por `dispatch`. O DOM interno é gerenciado pelo CodeMirror: não modificar diretamente `contentDOM` para alterar texto ou estruturar conteúdo. Usar transações para conteúdo e decorations para apresentação.

## Extensões

Extensões podem ser aninhadas em arrays, compostas e deduplicadas conforme a identidade dos valores. Precedência explícita e ordem de configuração determinam a prioridade em pontos como keymaps. Ao construir uma extensão reutilizável, exportar normalmente uma função/fábrica e definir política clara para múltiplas inclusões/configurações conflitantes.

## StateField e ViewPlugin

- `StateField`: manter estado imutável sincronizado com o ciclo transacional. Bom para informação que precisa participar do estado funcional.
- `ViewPlugin`: lógica imperativa associada à view: eventos, DOM auxiliar, observação de viewport e operações assíncronas. Implementar `destroy` para desfazer DOM/listeners e invalidar trabalho pendente.

O guia recomenda que plugins de view sejam uma camada de apresentação rasa, sem guardar estado autoritativo que deveria estar em `EditorState`.

## Ciclo de atualização e layout

`ViewUpdate` informa estado anterior/novo, transações, alterações do documento, seleção, viewport e geometria. A atualização de plugin ocorre antes da atualização do DOM do editor. Evitar leitura de layout nessa fase. Para medições DOM, usar `EditorView.requestMeasure` com fase de leitura e, se necessário, fase de escrita.

## Viewport

CodeMirror não renderiza o documento inteiro: desenha a região visível e uma margem. `viewport` representa o intervalo renderizado; `visibleRanges` exclui partes que podem estar ocultas por folding/widgets. Não percorrer o DOM esperando encontrar o documento completo.

## Decorations

Tipos principais:
- mark: estilo/atributos em um intervalo;
- widget: elemento DOM em uma posição;
- replace: oculta/substitui parte do documento.

Decorações podem ser fornecidas por facets ou plugins. Há restrições para decorações dependentes da view e que alteram layout. Se decoração deve ser unidade atômica para movimento/exclusão, avaliar `atomicRanges`.

## Outras primitivas úteis

- Gutters e `GutterMarker` para números de linha, diagnósticos e indicadores.
- Tooltips e hover tooltips para informação contextual.
- Panels para painéis integrados ao editor.
- `MatchDecorator` para padrões de texto em ranges visíveis.
- Themes/base themes para estilos consistentes.

## Armadilhas

- Não armazenar estado de negócio apenas no DOM.
- Não fazer `dispatch` recursivo durante atualização de plugin sem desenho deliberado.
- Não ler `getBoundingClientRect` repetidamente em handlers/transações; agendar medição.
- Não criar decorations completas a cada tecla sem mapear/incrementalizar quando possível.
- Não depender de classes CSS internas não documentadas sem justificativa e testes.

## Fontes

- System Guide: https://codemirror.net/docs/guide/
- Reference Manual (`@codemirror/view`): https://codemirror.net/docs/ref/
- Core Extensions: https://codemirror.net/docs/extensions/
- Manual fornecido: seção `@codemirror/view`.
