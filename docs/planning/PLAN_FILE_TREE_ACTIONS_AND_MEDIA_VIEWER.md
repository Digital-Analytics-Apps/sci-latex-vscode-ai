# Plano de Implementação: Ações da Árvore de Arquivos & Visualizadores de Mídia (PNG/PDF)
## Menu de Ações (Três Pontinhos), Modal de Exclusão, Download e Suporte a Visualização de Imagens e PDFs no Editor

- **Data**: 24 de Novembro de 2026
- **Status**: Planejado / Pronto para Execução
- **Domínio**: Frontend Editor (`sci-latex-vscode`)
- **Arquivos Afetados**:
  - `frontend/src/features/editor/types/files.types.ts`
  - `frontend/src/features/editor/services/editor.service.ts`
  - `frontend/src/features/editor/components/FileTreeSidebar.tsx`
  - `frontend/src/features/editor/components/EditorWorkspace.tsx`
  - `frontend/src/features/editor/components/EditorImageViewer.tsx` (Novo)
  - `frontend/src/features/editor/components/EditorPdfDocumentViewer.tsx` (Novo)
  - `frontend/src/features/editor/context/CollabEditorContext.tsx`
  - `backend/src/modules/projects/projects.service.ts` (Ajuste de classificação na importação de templates)

---

## 1. Diagnóstico do Problema & Motivação

### 1.1 Limitações Atuais na Árvore de Arquivos
1. **Apenas ícone de Lixeira (`Trash2`):**
   - Atualmente, ao passar o cursor sobre um arquivo que não seja o principal (`!file.isMain`), é exibido apenas um ícone direto de lixeira.
   - Não há opções adicionais para o usuário, como **baixar o arquivo** ou **copiar referências**.
2. **Confirmação Invasiva com `window.confirm`:**
   - A exclusão dispara um diálogo nativo e blocante do navegador (`window.confirm`), que quebra o design system do SCIA e não fornece feedback contextual ou prevenção de clique acidental de alta qualidade.
3. **Ausência de Download Individual:**
   - Usuários não conseguem baixar um arquivo específico (por exemplo, uma figura `.png` gerada ou um `.bib` de referências) sem baixar o projeto inteiro.

### 1.2 Impossibilidade de Visualizar Imagens (PNG/JPG) e PDFs no Editor
1. **Classificação Falha de Tipos (`fileType`):**
   - Arquivos binários vindos de templates são salvos no backend como `fileType: 'binary'` e no frontend mapeados para `'other'`.
   - Arquivos PDF são tratados como `'other'` tanto no backend quanto no frontend.
2. **Tratamento do Clique:**
   - Arquivos com tipo `'other'` (incluindo PDFs e imagens de templates) caem no fluxo de abertura textual (`handleOpenFile`).
   - O frontend busca texto em `/documents/:documentId/files/:fileId/content`, recebe string vazia e abre o arquivo no `CodeMirrorEditor`.
   - O usuário visualiza uma aba vazia com o `CodeMirror` em branco, sem renderização visual da imagem ou do PDF.

---

## 2. Arquitetura da Solução

```mermaid
flowchart TD
    subgraph FileTree["Árvore de Arquivos (FileTreeSidebar)"]
        Item["Item de Arquivo (.tex, .bib, .png, .pdf)"]
        Dots["Botão Três Pontinhos (MoreVertical)"]
        Click["Clique no Item"]
    end

    subgraph ActionsMenu["Menu de Ações (MUI Menu)"]
        OptDownload["1. Baixar Arquivo"]
        OptSnippet["2. Copiar Snippet LaTeX (se imagem)"]
        OptDelete["3. Excluir Arquivo"]
    end

    subgraph Confirmation["Modal de Confirmação (MUI Dialog)"]
        ConfirmDialog["Dialog estilizado com alerta, nome do arquivo e botões Cancelar / Excluir"]
    end

    subgraph Workspace["EditorWorkspace & Abas"]
        TabBar["EditorTabBar (Aba Ativa)"]
        SwitchViewer{"Tipo de Arquivo Ativo?"}
        TextViewer["CodeMirrorEditor (.tex, .bib, .sty, .cls)"]
        ImageViewer["EditorImageViewer (.png, .jpg, .svg)"]
        PdfViewer["EditorPdfDocumentViewer (.pdf de asset)"]
    end

    Item --> Dots
    Item --> Click
    Dots --> ActionsMenu
    ActionsMenu -->|Download| OptDownload
    ActionsMenu -->|Snippet| OptSnippet
    ActionsMenu -->|Excluir| ConfirmDialog
    Click --> TabBar
    TabBar --> SwitchViewer
    SwitchViewer -->|Texto| TextViewer
    SwitchViewer -->|Imagem| ImageViewer
    SwitchViewer -->|PDF| PdfViewer
```

---

## 3. Fases Detalhadas de Implementação

### Fase 1: Resolução Robusta de Tipos de Arquivos (Frontend & Backend)
1. **Expansão dos tipos em `files.types.ts`:**
   - Adicionar `'pdf'` explicitamente em `ProjectFile['type']`: `'tex' | 'bib' | 'style' | 'image' | 'pdf' | 'folder' | 'other'`.
2. **Classificação Defensiva por Extensão em `editor.service.ts`:**
   - Criar helper `inferFileType(path: string, backendFileType?: string): ProjectFileType`.
   - Extensões `.png`, `.jpg`, `.jpeg`, `.gif`, `.svg` -> `'image'`.
   - Extensão `.pdf` -> `'pdf'`.
   - Extensão `.bib` -> `'bib'`.
   - Extensão `.sty`, `.cls` -> `'style'`.
   - Extensão `.tex` -> `'tex'`.
3. **Backend `projects.service.ts`:**
   - Ao importar templates zip, inferir `fileType: 'image'` e `fileType: 'pdf'` em vez de rotular genericamente tudo como `'binary'`.

### Fase 2: Menu de Três Pontinhos (`MoreVertical`) & Modal de Exclusão
1. **Menu de Contexto por Item (`FileTreeSidebar.tsx`):**
   - Substituir o ícone direto de lixeira por um `IconButton` com `MoreVertical size={14}` visível em hover ou quando o menu estiver aberto.
   - Estado de menu ancorado (`menuAnchor: { el: HTMLElement; file: ProjectFile } | null`).
   - Itens do menu:
     - **Baixar arquivo:** Ícone `Download`. Aciona download direto com autenticação via blob.
     - **Copiar Código LaTeX:** Exibido se o arquivo for `'image'`. Copia `\begin{figure}...`.
     - **Excluir:** Ícone `Trash2` com `color: 'error.main'`. Desabilitado se `file.isMain`.
2. **Modal de Confirmação de Exclusão (`Dialog`):**
   - Substituir `window.confirm()` por um `Dialog` padronizado MUI:
     - Título com ícone `AlertTriangle` estilizado.
     - Mensagem clara: *"Tem certeza que deseja excluir o arquivo **nome-do-arquivo**? Esta ação não pode ser desfeita."*
     - Botões *"Cancelar"* e *"Excluir"* (com estado de carregamento e cor de erro).

### Fase 3: Serviço e Utilitário de Download de Arquivo
1. **Endpoint e Função de Download:**
   - Criar `downloadProjectFile(documentId: string, file: ProjectFile)` em `editor.service.ts`.
   - Para arquivos com `id` (armazenados no MinIO ou DB):
     - Realizar GET em `/documents/${documentId}/files/${file.id}/raw` com `responseType: 'blob'`.
     - Gerar URL temporária via `URL.createObjectURL(blob)` e disparar download programático com `a.download = file.name`.
   - Para o `main.tex`:
     - Gerar Blob a partir do conteúdo textual atual do editor e disparar download como `main.tex`.

### Fase 4: Visualizadores de Mídia no Workspace (`EditorWorkspace.tsx`)
1. **Criação do Componente `EditorImageViewer.tsx`:**
   - Renderização no painel central do editor quando a aba ativa for uma imagem (`.png`, `.jpg`, `.svg`, etc.).
   - Ferramentas integradas:
     - Zoom in / Zoom out / Redefinir zoom.
     - Informações do arquivo (nome, tamanho em KB, resolução).
     - Botão "Copiar Snippet LaTeX" com toast/feedback de copiado.
     - Botão "Baixar Imagem".
2. **Criação do Componente `EditorPdfDocumentViewer.tsx`:**
   - Renderização de PDFs anexos do projeto (não confundir com o preview de compilação).
   - Renderização via `iframe` ou `<object data="{blobUrl}" type="application/pdf" />` com barra superior de controle e download.
3. **Alternância Condicional no `EditorWorkspace.tsx`:**
   - Inspecionar a extensão ou tipo do `activeFile`:
     - Se `image` -> `<EditorImageViewer documentId={documentId} file={activeProjectFile} />`.
     - Se `pdf` -> `<EditorPdfDocumentViewer documentId={documentId} file={activeProjectFile} />`.
     - Se textual (`tex`, `bib`, `sty`, `cls`) -> `<CodeMirrorEditor ... />`.

### Fase 5: Validação, Testes e Documentação
1. **Verificação de Tipos TypeScript:**
   - `npx tsc --noEmit` no backend e no frontend (0 erros).
2. **Testes Unitários:**
   - Teste unitário de renderização do menu de 3 pontinhos e do modal de exclusão em `FileTreeSidebar.test.tsx`.
   - Teste unitário da inferência de tipos em `editor.service.test.ts`.
3. **Atualização das Especificações:**
   - Atualizar `docs/planning/specs/collaborative-editor-spec.md` e `docs/planning/STATUS.md`.
