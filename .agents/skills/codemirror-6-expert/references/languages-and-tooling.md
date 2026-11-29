# Linguagens e recursos do editor no SCIA

## Linguagem LaTeX no SCIA (verificado no código)

O SCIA **não** usa um pacote `@codemirror/lang-latex`. A configuração real em `frontend/src/features/editor/extensions/config/createEditorExtensions.ts` usa:

- `@codemirror/legacy-modes/mode/stex` via `StreamLanguage.define({ ...stex, languageData: { commentTokens: { line: '%' }, closeBrackets: { brackets: ['(', '[', '{', "'", '"', '`', '$'] } } })`.
- `@codemirror/language`: `bracketMatching()`, `codeFolding()`, `foldGutter()`, `indentOnInput()`, `defaultHighlightStyle` / `syntaxHighlighting`, e o `foldService` customizado `latexFoldService` (`extensions/latex/latexFolding.ts`), que dobra ambientes `\begin{env}...\end{env}` e seções (`\section`, `\chapter`, `\subsection`, `\subsubsection`), ignorando linhas comentadas com `%`.

## Comandos, keymaps e histórico

- `extensions/config/editorKeymaps.ts` define três camadas com `Prec`:
  - `highPriorityKeymap` (`Prec.high`): `closeBracketsKeymap`, `Mod-/` (`toggleComment`), `Mod-d` (`selectNextOccurrence`).
  - `standardKeymap` (`Prec.default`): `defaultKeymap`, `foldKeymap`, `searchKeymap`, `indentWithTab`, `Alt-g` (`gotoLine`), `Alt-ArrowUp`/`Down`, `Shift-Alt-ArrowUp`/`Down`, `Mod-Shift-k` (`deleteLine`), `Ctrl-Shift-\` (`cursorMatchingBracket`).
  - `lowPriorityKeymap` (`Prec.low`): `lintKeymap`.
- `extensions/history/historyExtension.ts`: usa `historyCompart` com `history({ minDepth: 300, newGroupDelay: 500 })` + `Prec.default(keymap.of(historyKeymap))`. `triggerUndo`/`triggerRedo` verificam `view.state.readOnly` e chamam `view.focus()`.

## Search e Merge

- `@codemirror/search`: `search({ top: true })` e `highlightSelectionMatches()`; `openSearchPanel(view)` exposto via `registerEditorActions`.
- `@codemirror/merge`: `EditorDiffViewer.tsx` usa `MergeView` (modo split) e `unifiedMergeView` (modo unified) em modo `EditorState.readOnly.of(true)` com `StreamLanguage.define(stex)` para comparar `snapshot.content` com `currentContent`.
  - **Observação de auditoria:** `EditorDiffViewer.tsx` compara `snapshot.content` contra `documentData.content` (arquivo raiz), mesmo em projetos multi-arquivo.

## Autocomplete e Hover BibTeX

- `@codemirror/autocomplete`: configurado via `autocompleteCompart` com `autocompletion({ override: [latexCompletionSource], defaultKeymap: true })`.
- `extensions/latex/latexAutocomplete.ts`: fornece snippets LaTeX (`snippetCompletion`), autocompletar de citações a partir do conteúdo `.bib` do projeto (`bibContentRef.current`) e `createBibHoverTooltip` usando DOM seguro (`textContent`).

## Lint LaTeX e LanguageTool (gramática/ortografia)

O SCIA combina duas fontes de `@codemirror/lint` restritas a arquivos `.tex`:

1. **Lint estrutural e de compilação (`extensions/latex/latexLinter.ts`):**
   - `parseLatexCompilerError`: extrai linha (`l.<n>`, `line <n>`, `input line <n>`) do erro do TeX Live e cria `Diagnostic` de severidade `'error'`.
   - `validateLatexStructure`: verifica balanceamento de `\begin{...}` / `\end{...}` linha a linha com severidade `'warning'`.
   - Disparado imediatamente quando `compileError` muda via `forceLinting(view)`.
2. **Lint gramatical e ortográfico (`services/languagetool.service.ts` + `CodeMirrorEditor.tsx`):**
   - `grammarLinterCompart` registra `linter(grammarLinterSource, { delay: 2500 })`.
   - `prepareLatexForLint(text)` mascara comentários `%`, matemática (`$$...$$`, `\[...\]`, `$...$`, `\( ...\)`) e comandos LaTeX substituindo-os por espaços (`' '.repeat(...)`) **preservando exatamente a contagem de caracteres UTF-16 e quebras de linha**, para que `match.offset` e `match.length` do backend LanguageTool correspondam aos offsets do CodeMirror.
   - Envia `POST /languagetool/check` com `AbortController` (cancelado em `update.docChanged`, `readOnly`, offline ou unmount) e cache em memória `lastGrammarResultRef`.
   - **Cuidado de auditoria:** `lastGrammarResultRef` usa chave `${spellLang}\0${maskedText}` sem `activeFile` e, embora `update.docChanged` aborte requisições pendentes, o mapeamento não usa `ChangeDesc` se uma resposta chegasse após mutação. Falhas propagam para `grammarError` exibido no `EditorStatusBar`.

## Fontes

- Reference Manual: https://codemirror.net/docs/ref/
- Core Extensions: https://codemirror.net/docs/extensions/
- Examples: https://codemirror.net/examples/
- Manual fornecido: seções `language`, `streamparser`, `commands`, `search`, `autocomplete`, `lint`, `merge`, `lsp-client`.
