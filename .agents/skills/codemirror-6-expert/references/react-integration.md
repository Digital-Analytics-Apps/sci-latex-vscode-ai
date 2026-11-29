# Integração React + CodeMirror 6 no SCIA

> Esta referência documenta o padrão real verificado no SCIA (`frontend/src/features/editor/`) e os pontos críticos de auditoria. Não é uma API oficial do CodeMirror.

## Responsabilidades no SCIA

React controla ciclo de vida do componente, abas, painéis (`EditorWorkspace`, `CollabEditorContext`), sockets (`useCollabWebSocket`) e configurações (`EditorSettings`). CodeMirror controla estado transacional por arquivo (`Map<string, EditorState>`) e o DOM interno da `EditorView`.

## Padrão real implementado em `CodeMirrorEditor.tsx`

- **Montagem única por documento:** `EditorWorkspace.tsx` renderiza `<CodeMirrorEditor key={documentId} ... />`. O `useEffect` de montagem em `CodeMirrorEditor.tsx` cria uma única `EditorView`, registra ações (`undo`, `redo`, `openSearch`, `insertSnippet`, `getSyncedVersions`), conecta listeners de mouse/scroll (`scheduleScrollUpdate`) e chama `view.destroy()` no cleanup.
- **Multi-arquivo sem desmontar a view:** `fileStatesRef = useRef<Map<string, EditorState>>` guarda um `EditorState` por arquivo aberto. Na troca de `activeFile`, salva `view.state` do arquivo anterior, cria ou recupera `nextState`, chama `view.setState(nextState)` e sincroniza compartimentos dinâmicos (`themeCompart`, `readOnlyCompart`, `setCommentsEffect`, `setRemoteCursorsEffect`).
- **Canal imperativo fora do batching do React:** `registerCollabUpdatesListener` (`applyCollabUpdatesBatch`) e `registerResyncListener` (`resyncFileState`) recebem eventos WebSocket diretamente sem passar por `useState`, evitando descarte de lotes em rajadas de `PULL_UPDATES_RESPONSE`.
- **Refs para callbacks e props dinâmicas:** `activeFileRef`, `collabEpochRef`, `isConnectedRef`, `settingsRef`, `themeRef`, `readOnlyRef`, `commentsRef`, `remoteCursorsRef` e refs de callbacks evitam recriação da `EditorView` ou das extensões memoizadas (`buildExtensionsForFile`).
- **Reconfiguração por `Compartment`s (`editorCompartments.ts`):** `themeCompart`, `wordWrapCompart`, `autoCloseBracketsCompart`, `autocompleteCompart`, `linterCompart`, `grammarLinterCompart`, `spellcheckCompart`, `editorConfigCompart`, `phrasesCompart` e `readOnlyCompart`.

## Pontos de atenção e bugs verificados na auditoria

1. **`resyncFileState` com `clearAll = true` sobrescreve aba secundária ativa:**
   - Em `CollabEditorContext.tsx` (mudança de `collabEpoch` na reconexão ou `SNAPSHOT_RESTORED`), chama-se `resyncListenerRef.current?.(rootPath, doc.content, version, true)`.
   - Em `CodeMirrorEditor.tsx:757-763`, se `activeFileRef.current` for um arquivo secundário (não `rootPath`), `if (targetFile === activeFileRef.current || clearAll)` entra e grava `newContent` (conteúdo do arquivo raiz) sob `fileStatesRef.current.set(activeFileRef.current, freshState)`.
   - Além disso, `EditorState.create({ doc: newContent, ... })` descarta quaisquer `sendableUpdates` (`unconfirmed`) pendentes em memória.
2. **Hidratação tardia de aba secundária (`CodeMirrorEditor.tsx:554-568`):**
   - O `useEffect` que verifica `syncedVer === 0 && currentState.doc.length === 0 && content.length > 0` recria o estado se conteúdo chegar depois da abertura. Garantir que nunca execute sobre um arquivo que teve edições locais ainda não confirmadas (`sendableUpdates(currentState).length > 0`).
3. **Efeito de troca de aba com dependências amplas (`CodeMirrorEditor.tsx:551`):**
   - Depende de `[activeFile, buildExtensionsForFile, collabVersion, content]`; depende do guard `if (prevActiveFileRef.current === activeFile) return;` para não rodar `setState` durante digitação normal.
4. **Serialização `doc.toString()` debounced (`CodeMirrorEditor.tsx:350-360`):**
   - `handleViewUpdate` agenda `onDocContentChange` com `250ms` de debounce para alimentar `documentData.content` / `fileContents` (usados por outline, `EditorDiffViewer` e `autoCompile`), evitando custo por tecla.
5. **Layout de comentários (`useCommentLayoutPositions.ts`):**
   - Mede `getBoundingClientRect()` e `view.coordsAtPos(...)` via `setTimeout(150ms)` em `docChanged`/`comments` e `requestAnimationFrame` no evento `scroll` de `view.scrollDOM`.
6. **Cache do corretor gramatical (`lastGrammarResultRef`):**
   - Armazena `{ cacheKey, diagnostics }` sem incluir `activeFile` na chave; se dois arquivos `.tex` distintos tiverem o mesmo texto mascarado, podem compartilhar cache entre trocas de aba.

## Testes recomendados

- Montagem/desmontagem sob React Strict Mode sem vazamento de `EditorView`, listeners DOM, timers ou WebSockets.
- Troca de abas `main.tex` <-> `refs.bib` preservando `unconfirmed`, `getSyncedVersion`, seleção e histórico undo/redo, além de receber `PULL_UPDATES_RESPONSE` em aba em background.
- Reconexão com mudança de `collabEpoch` ou `SNAPSHOT_RESTORED` com aba secundária ativa (garantir que não mistura conteúdo do arquivo raiz com o secundário).
- Atualização de tema, `settings` e `readOnly` via `Compartment` sem resetar seleção ou histórico.

## Referências

- API EditorView: https://codemirror.net/docs/ref/
- System Guide: https://codemirror.net/docs/guide/
