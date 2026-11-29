import { useCallback, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { CompileLatexResponse, EditorService } from '../services/editor.service';

export interface LatexCompileOptions {
  engine?: 'pdflatex' | 'xelatex' | 'lualatex';
  draftMode?: boolean;
  stopOnError?: boolean;
}

export function useLatexCompiler(documentId: string) {
  const [lastCompiledAt, setLastCompiledAt] = useState<string | null>(null);

  const mutation = useMutation<CompileLatexResponse, Error, LatexCompileOptions | undefined>({
    mutationFn: (options) =>
      EditorService.compileLatex({
        documentId,
        engine: options?.engine,
        draftMode: options?.draftMode,
        stopOnError: options?.stopOnError,
      }),
    onSuccess: () => {
      setLastCompiledAt(new Date().toLocaleTimeString());
    },
  });

  const recompile = useCallback(
    async (options?: LatexCompileOptions) => {
      try {
        await mutation.mutateAsync(options);
      } catch {
        // mutation.error já é atualizado reativamente pelo TanStack Query
      }
    },
    [mutation]
  );

  return {
    pdfBlobUrl: mutation.data || null,
    isCompiling: mutation.isPending,
    compileError: mutation.error?.message || null,
    lastCompiledAt,
    recompile,
    compileMutation: mutation,
  };
}
