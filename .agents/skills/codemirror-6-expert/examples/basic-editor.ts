// Exemplo didático mínimo. Validar versões e imports no projeto antes de usar.
import { EditorState } from "@codemirror/state"
import { EditorView, keymap } from "@codemirror/view"
import { defaultKeymap } from "@codemirror/commands"

const state = EditorState.create({
  doc: "\\documentclass{article}\n\\begin{document}\nHello SCIA\\end{document}",
  extensions: [keymap.of(defaultKeymap)],
})

const view = new EditorView({
  state,
  parent: document.querySelector("#editor")!,
})

// Em uma aplicação, destruir a view no cleanup do componente que a criou.
// view.destroy()
