import { EditorState, Extension } from '@codemirror/state';
import { UiLanguage } from '../../../../types/settings';

export const portuguesePhrases: Record<string, string> = {
  // Painel de Busca e Substituição (@codemirror/search)
  Find: 'Localizar',
  Replace: 'Substituir',
  next: 'Próximo',
  previous: 'Anterior',
  all: 'Todos',
  'match case': 'Diferenciar maiúsculas/minúsculas',
  regexp: 'Expressão regular',
  'by word': 'Palavra inteira',
  replace: 'Substituir',
  'replace all': 'Substituir todos',
  close: 'Fechar (Esc)',
  'current match': 'ocorrência atual',
  'on line': 'na linha',
  'replaced match on line $': 'ocorrência substituída na linha $',
  'replaced $ matches': '$ ocorrências substituídas',

  // Ir para a Linha (@codemirror/search: gotoLine)
  'Go to line': 'Ir para a linha',
  go: 'Ir',

  // Code Folding (@codemirror/language)
  'Fold line': 'Recolher bloco',
  'Unfold line': 'Expandir bloco',
  'Folded lines': 'Linhas recolhidas',
  'Unfolded lines': 'Linhas expandidas',
  'folded code': 'código recolhido',
  unfold: 'expandir',
  to: 'até',

  // Diagnósticos e Linter (@codemirror/lint)
  Diagnostics: 'Diagnósticos de Código',
  'No diagnostics': 'Nenhum erro encontrado',
};

const ptBrExtension: Extension = EditorState.phrases.of(portuguesePhrases);
const enUsExtension: Extension = [];

export function getEditorPhrasesExtension(uiLanguage: UiLanguage): Extension {
  return uiLanguage === 'en' ? enUsExtension : ptBrExtension;
}
