// Pseudocódigo TypeScript orientativo. Não é protocolo de produção pronto.
import {
  collab,
  getSyncedVersion,
  receiveUpdates,
  sendableUpdates,
} from "@codemirror/collab"
import { EditorView, ViewPlugin } from "@codemirror/view"

// O transporte (WebSocket/HTTP), validação, retries, cancelamento,
// deduplicação e serialização pertencem à aplicação.
function collaborationExtension(session: TransportSession, startVersion: number) {
  const transportPlugin = ViewPlugin.fromClass(class {
    private stopped = false
    private pushing = false

    constructor(private view: EditorView) {
      void this.pullLoop()
    }

    update(update: { docChanged: boolean }) {
      if (update.docChanged) void this.pushPending()
    }

    private async pushPending() {
      if (this.stopped || this.pushing) return
      const updates = sendableUpdates(this.view.state)
      if (!updates.length) return

      this.pushing = true
      try {
        await session.push({
          version: getSyncedVersion(this.view.state),
          updates: serializeUpdates(updates),
        })
      } finally {
        this.pushing = false
      }
      // Uma implementação real deve reagendar com backoff/cancelamento
      // e verificar updates pendentes após cada ACK/resposta.
    }

    private async pullLoop() {
      while (!this.stopped) {
        const version = getSyncedVersion(this.view.state)
        const incoming = await session.pull({ version })
        if (this.stopped) return
        this.view.dispatch(receiveUpdates(this.view.state, deserializeUpdates(incoming)))
      }
    }

    destroy() {
      this.stopped = true
      session.close()
    }
  })

  return [collab({ startVersion }), transportPlugin]
}

// Tipos auxiliares omitidos deliberadamente: o formato de wire deve ser
// definido e validado pelo protocolo real do SCIA.
declare interface TransportSession {
  push(message: unknown): Promise<void>
  pull(message: unknown): Promise<unknown[]>
  close(): void
}
declare function serializeUpdates(updates: readonly unknown[]): unknown[]
declare function deserializeUpdates(updates: unknown[]): never[]
