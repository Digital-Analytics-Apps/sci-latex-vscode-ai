# Fontes oficiais CodeMirror 6

## Portal de documentação

- Portal: https://codemirror.net/docs/
- System Guide: https://codemirror.net/docs/guide/
- Reference Manual: https://codemirror.net/docs/ref/
- Core Extensions: https://codemirror.net/docs/extensions/
- Examples: https://codemirror.net/examples/
- Collaborative Editing Example: https://codemirror.net/examples/collab/
- Migration Guide: https://codemirror.net/docs/migration/
- Changelog: https://codemirror.net/docs/changelog/

## Organização apresentada pelo portal

O portal separa a documentação em guia conceitual, manual completo de API, lista de extensões centrais, exemplos, migração, pacotes comunitários e changelog. A skill deve escolher a fonte adequada: guia para conceitos; manual para assinatura/API; exemplos para fluxo; changelog e tipos instalados para confirmar diferenças de versão.

## Pacotes instalados no SCIA (verificado em `package.json`)

### Frontend (`frontend/package.json`)
- `@codemirror/state` (`^6.7.6`)
- `@codemirror/view` (`^6.43.15`)
- `@codemirror/language` (`^6.13.1`)
- `@codemirror/legacy-modes` (`^6.5.5` — usado para `stex` via `StreamLanguage`)
- `@codemirror/commands` (`^6.11.1`)
- `@codemirror/search` (`^6.7.2`)
- `@codemirror/autocomplete` (`^6.20.4`)
- `@codemirror/lint` (`^6.9.7`)
- `@codemirror/collab` (`^6.1.1`)
- `@codemirror/merge` (`^6.12.3`)

### Backend (`backend/package.json`)
- `@codemirror/collab` (`^6.1.1`)
- `@codemirror/state` (`^6.7.6`)

> Pacotes presentes no manual de referência (`text.md`), mas **não** instalados atualmente no SCIA: `@codemirror/streamparser`, `@codemirror/language-data`, `@codemirror/lsp-client` e o bundle `codemirror`.

## Como verificar a versão

A documentação online pode evoluir. Antes de usar uma assinatura específica:

1. Verificar versões diretas e transitivas no `package.json` e lockfile do SCIA.
2. Consultar os `.d.ts` da versão instalada e o código da versão correspondente.
3. Verificar changelog/migration guide quando houver API nova, deprecated ou comportamento divergente.
4. Evitar copiar exemplos de uma versão diferente sem validar imports e tipos.

## Limite da pesquisa incorporada

O arquivo `text.md` enviado pelo usuário contém o Reference Manual (incluindo os pacotes listados acima). A pesquisa complementar consultou o portal, System Guide, Core Extensions e exemplo oficial de colaboração. Esta skill mantém links para consulta futura; não afirma que todo o conteúdo mutável do site foi copiado integralmente para os arquivos locais.
