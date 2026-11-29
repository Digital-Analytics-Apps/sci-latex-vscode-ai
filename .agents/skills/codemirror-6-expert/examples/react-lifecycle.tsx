// Padrão ilustrativo de ciclo de vida React; não é um wrapper oficial.
import { useEffect, useRef } from "react"
import { EditorState, Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"

interface Props {
  initialDocument: string
  extensions: Extension[]
}

export function CodeEditor({ initialDocument, extensions }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)

  useEffect(() => {
    if (!hostRef.current) return

    const state = EditorState.create({
      doc: initialDocument,
      extensions,
    })
    const view = new EditorView({ state, parent: hostRef.current })
    viewRef.current = view

    return () => {
      view.destroy()
      if (viewRef.current === view) viewRef.current = null
    }
    // Este exemplo trata initialDocument/extensions como configuração inicial.
    // Mudanças em runtime precisam de um contrato separado e explícito.
  }, [])

  return <div ref={hostRef} />
}
