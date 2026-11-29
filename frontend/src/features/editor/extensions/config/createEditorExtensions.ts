import { autocompletion, closeBrackets, CompletionSource } from '@codemirror/autocomplete';
import { collab } from '@codemirror/collab';
import {
  bracketMatching,
  codeFolding,
  defaultHighlightStyle,
  foldGutter,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { Diagnostic, linter, lintGutter } from '@codemirror/lint';
import { highlightSelectionMatches, search } from '@codemirror/search';
import { EditorState, Extension } from '@codemirror/state';
import {
  crosshairCursor,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  hoverTooltip,
  lineNumbers,
  placeholder,
  rectangularSelection,
  scrollPastEnd,
  ViewUpdate,
} from '@codemirror/view';
import { EditorSettings } from '../../../../types/settings';
import {
  collabPushPlugin,
  CollabSyncConfig,
  collabSyncFacet,
  syncedDocField,
} from '../collab/collabExtension';
import { commentsField } from '../comments/commentsExtension';
import { remoteCursorsField } from '../cursors/remoteCursorsExtension';
import { createHistoryExtension } from '../history/historyExtension';
import { latexFoldService } from '../latex/latexFolding';
import {
  codeMirrorDarkSyntaxHighlighting,
  codeMirrorDarkTheme,
  codeMirrorLightTheme,
} from '../theme/editorThemes';
import {
  autoCloseBracketsCompart,
  autocompleteCompart,
  editorConfigCompart,
  getEditorConfigExtension,
  getSpellcheckExtension,
  grammarLinterCompart,
  linterCompart,
  phrasesCompart,
  readOnlyCompart,
  spellcheckCompart,
  themeCompart,
  wordWrapCompart,
} from './editorCompartments';
import { highPriorityKeymap, lowPriorityKeymap, standardKeymap } from './editorKeymaps';
import { getEditorPhrasesExtension } from './editorPhrases';

export interface CreateEditorExtensionsParams {
  startVersion: number;
  theme: 'dark' | 'light';
  settings: EditorSettings;
  readOnly: boolean;
  collabSyncConfig: CollabSyncConfig;
  latexCompletionSource: CompletionSource;
  bibHoverTooltip: ReturnType<typeof hoverTooltip>;
  latexLinterSource: (view: EditorView) => readonly Diagnostic[] | Promise<readonly Diagnostic[]>;
  grammarLinterSource: (view: EditorView) => Promise<Diagnostic[]>;
  onCommentMarkClick: (commentId: string) => void;
  onUpdate: (update: ViewUpdate) => void;
}

export function createEditorExtensions(params: CreateEditorExtensionsParams): Extension[] {
  const {
    startVersion,
    theme,
    settings,
    readOnly,
    collabSyncConfig,
    latexCompletionSource,
    bibHoverTooltip,
    latexLinterSource,
    grammarLinterSource,
    onCommentMarkClick,
    onUpdate,
  } = params;

  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    wordWrapCompart.of(settings.wordWrap ? EditorView.lineWrapping : []),
    scrollPastEnd(),
    placeholder(
      settings.uiLanguage === 'en'
        ? 'Type your LaTeX document or command here (e.g., \\documentclass{article})...'
        : 'Digite seu documento ou comando LaTeX aqui (ex: \\documentclass{article})...'
    ),
    phrasesCompart.of(getEditorPhrasesExtension(settings.uiLanguage)),

    latexFoldService,
    foldGutter(),
    codeFolding(),
    EditorState.allowMultipleSelections.of(true),
    rectangularSelection(),
    crosshairCursor(),
    dropCursor(),
    highlightSelectionMatches(),

    bracketMatching(),
    autoCloseBracketsCompart.of(settings.autoCloseBrackets ? closeBrackets() : []),
    indentOnInput(),

    createHistoryExtension({ minDepth: 300 }),
    search({ top: true }),

    linterCompart.of(
      settings.codeCheck
        ? [lintGutter(), linter(latexLinterSource), lowPriorityKeymap]
        : settings.spellcheck
          ? [lintGutter(), lowPriorityKeymap]
          : []
    ),
    grammarLinterCompart.of(
      settings.spellcheck ? [linter(grammarLinterSource, { delay: 2500 })] : []
    ),

    bibHoverTooltip,
    highPriorityKeymap,
    standardKeymap,

    StreamLanguage.define({
      ...stex,
      languageData: {
        commentTokens: { line: '%' },
        closeBrackets: { brackets: ['(', '[', '{', "'", '"', '`', '$'] },
      },
    }),

    autocompleteCompart.of(
      settings.autoComplete
        ? autocompletion({
            override: [latexCompletionSource],
            defaultKeymap: true,
          })
        : []
    ),
    remoteCursorsField,
    commentsField,
    themeCompart.of(
      theme === 'light'
        ? [codeMirrorLightTheme, syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
        : [codeMirrorDarkTheme, codeMirrorDarkSyntaxHighlighting]
    ),
    spellcheckCompart.of(getSpellcheckExtension(settings.spellcheck, settings.spellcheckLanguage)),
    editorConfigCompart.of(
      getEditorConfigExtension(settings.fontSize, settings.lineHeight, settings.nonBlinkingCursor)
    ),
    readOnlyCompart.of(EditorState.readOnly.of(Boolean(readOnly))),

    // @codemirror/collab gera automaticamente um clientID aleatório único por instância de EditorState
    collab({ startVersion }),
    syncedDocField,
    collabSyncFacet.of(collabSyncConfig),
    collabPushPlugin,

    EditorView.domEventHandlers({
      click(event) {
        const target = event.target as HTMLElement | null;
        const mark = target?.closest('.cm-comment-mark') as HTMLElement | null;
        if (mark) {
          const commentId = mark.getAttribute('data-comment-id');
          if (commentId) {
            onCommentMarkClick(commentId);
          }
        }
      },
    }),
    EditorView.updateListener.of(onUpdate),
  ];
}
