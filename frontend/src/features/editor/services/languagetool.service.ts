import axios from 'axios';
import { getErrorMessage, httpClient } from '../../../api/httpClient';

export interface LanguageToolReplacement {
  value: string;
}

export interface LanguageToolRule {
  id: string;
  description: string;
  issueType?: string;
  category?: {
    id?: string;
    name?: string;
  };
}

export interface LanguageToolMatch {
  message: string;
  shortMessage?: string;
  offset: number;
  length: number;
  rule: LanguageToolRule;
  replacements: LanguageToolReplacement[];
}

export interface CheckGrammarResponse {
  matches: LanguageToolMatch[];
  language?: {
    name: string;
    code: string;
  };
}

/**
 * Prepara o documento LaTeX para verificação ortográfica e gramatical.
 * Mascara comandos estruturais, metadados de pacotes, identificadores de citação/referência
 * e expressões matemáticas ($...$), substituindo-os por espaços equivalentes.
 *
 * CRUCIAL: Mantém a contagem exata de caracteres e quebras de linha para que
 * os offsets (from, to) do LanguageTool coincidam 100% com as posições no CodeMirror.
 */
export function prepareLatexForLint(text: string): string {
  if (!text) return '';

  let masked = text;

  // 1. Mascara comentários (% até o fim da linha, mantendo a quebra de linha)
  masked = masked.replace(/%[^\r\n]*/g, (match) => ' '.repeat(match.length));

  // 2. Mascara blocos de matemática display ($$...$$ ou \[...\])
  masked = masked.replace(/\$\$[\s\S]*?\$\$/g, (match) => match.replace(/[^\r\n]/g, ' '));
  masked = masked.replace(/\\\[[\s\S]*?\\\]/g, (match) => match.replace(/[^\r\n]/g, ' '));

  // 3. Mascara matemática inline ($...$ ou \(...\))
  masked = masked.replace(/\$[^$\r\n]+\$/g, (match) => ' '.repeat(match.length));
  masked = masked.replace(/\\\([\s\S]*?\\\)/g, (match) => match.replace(/[^\r\n]/g, ' '));

  // 4. Mascara comandos técnicos com seus argumentos (identificadores não são texto natural)
  const technicalCommandRegex =
    /\\(?:documentclass|usepackage|begin|end|cite|citep|citet|ref|pageref|label|input|include|bibliography|bibliographystyle)\*?(?:\[[^\]]*\])?(?:\{[^}]*\})?/g;
  masked = masked.replace(technicalCommandRegex, (match) => match.replace(/[^\r\n]/g, ' '));

  // 5. Mascara outros comandos LaTeX iniciados por barra (ex: \textbf, \section, \item, etc.),
  // preservando o texto interno dentro das chaves para que seja devidamente corrigido
  masked = masked.replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?/g, (match) => ' '.repeat(match.length));

  return masked;
}

/**
 * Envia texto mascarado para verificação no endpoint LanguageTool do backend.
 * Não utiliza fallbacks silenciosos: falhas do serviço são propagadas para exibição explícita.
 */
export async function checkGrammarAndSpelling(
  text: string,
  language = 'pt-BR',
  options?: { signal?: AbortSignal }
): Promise<LanguageToolMatch[]> {
  if (!text || !text.trim()) return [];

  const maskedText = prepareLatexForLint(text);
  if (!maskedText.trim()) return [];

  try {
    const res = await httpClient.post<CheckGrammarResponse>(
      '/languagetool/check',
      {
        text: maskedText,
        language,
      },
      {
        signal: options?.signal,
        timeout: 25000,
      }
    );

    if (!res.data || !Array.isArray(res.data.matches)) {
      throw new Error('Resposta inválida do serviço de correção gramatical.');
    }

    return res.data.matches;
  } catch (error: unknown) {
    if (axios.isCancel(error)) {
      return [];
    }
    throw new Error(
      getErrorMessage(error, 'Serviço de correção ortográfica/gramatical indisponível'),
      { cause: error }
    );
  }
}
