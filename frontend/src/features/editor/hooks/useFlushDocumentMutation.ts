import { useMutation, useQueryClient } from '@tanstack/react-query';
import { EditorService, FlushDocumentResponse } from '../services/editor.service';
import { editorKeys } from '../../../api/queryKeys';

export interface FlushDocumentVariables {
  label?: string;
}

export function useFlushDocumentMutation(documentId: string) {
  const queryClient = useQueryClient();

  return useMutation<FlushDocumentResponse, Error, FlushDocumentVariables | void>({
    mutationFn: (vars) =>
      EditorService.flushDocument({
        documentId,
        label: vars && 'label' in vars ? vars.label : undefined,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: editorKeys.history(documentId),
      });
    },
  });
}
