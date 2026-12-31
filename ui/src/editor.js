import { EditorState, EditorSelection, StateField } from "@codemirror/state";
import { EditorView, keymap, drawSelection, dropCursor, placeholder, showTooltip, Decoration, ViewPlugin, WidgetType } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from "@codemirror/commands";
import { markdown, markdownLanguage, markdownKeymap } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { search, searchKeymap, highlightSelectionMatches, openSearchPanel, gotoLine } from "@codemirror/search";
import { autocompletion } from "@codemirror/autocomplete";
import { tags as t } from "@lezer/highlight";
import { icon } from "./icons.js";

const colors = HighlightStyle.define([
  { tag: t.heading, fontWeight: "680", color: "var(--ink)" },
  { tag: t.strong, fontWeight: "680" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.processingInstruction, t.contentSeparator, t.labelName], color: "var(--muted)", fontWeight: "400" },
  { tag: [t.link, t.url], color: "var(--accent)" },
  { tag: t.quote, color: "var(--soft)" },
  { tag: t.monospace, color: "var(--cyan)" },
  { tag: t.comment, color: "var(--muted)", fontStyle: "italic" },
  { tag: [t.keyword, t.bool, t.null], color: "var(--violet)" },
  { tag: [t.string, t.regexp], color: "var(--green)" },
  { tag: t.number, color: "var(--amber)" },
  { tag: [t.typeName, t.className, t.propertyName], color: "var(--cyan)" },
  { tag: t.function(t.variableName), color: "var(--accent)" },
]);

const phrases = EditorState.phrases.of({
  Find: "Buscar", Replace: "Reemplazar", next: "Siguiente", previous: "Anterior", all: "Todos",
  "match case": "Mayúsculas", regexp: "Regex", "by word": "Palabra", replace: "Reemplazar", "replace all": "Reemplazar todo", close: "Cerrar", "Go to line": "Ir a la línea", go: "Ir",
});

// Envuelve la selección (o la desenvuelve si ya lo está).
const wrap = (mark) => (view) => {
  view.dispatch(view.state.changeByRange((r) => {
    const { doc } = view.state, n = mark.length;
    const same = (from) => doc.sliceString(from, from + n) === mark;
    // "*" no debe confundirse con el borde de "**"
    const lone = mark !== "*" || (doc.sliceString(r.from - 2, r.from) !== "**" || doc.sliceString(r.from - 3, r.from) === "***");
    if (r.from >= n && same(r.from - n) && same(r.to) && lone)
      return { changes: [{ from: r.from - n, to: r.from }, { from: r.to, to: r.to + n }], range: EditorSelection.range(r.from - n, r.to - n) };
    return { changes: [{ from: r.from, insert: mark }, { from: r.to, insert: mark }], range: EditorSelection.range(r.from + n, r.to + n) };
  }), { userEvent: "input", scrollIntoView: true });
  view.focus();
  return true;
};

const PREFIX = /^(\s*)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )?/;
const prefix = (mark) => (view) => {
  const { state } = view, lines = new Map();
  for (const r of state.selection.ranges)
    for (let n = state.doc.lineAt(r.from).number; n <= state.doc.lineAt(r.to).number; n++) lines.set(n, state.doc.line(n));
  const all = [...lines.values()];
  const wanted = (i) => mark === "1. " ? `${i + 1}. ` : mark;
  const on = all.every((l, i) => PREFIX.exec(l.text)[2] === wanted(i));
  const changes = all.map((l, i) => {
    const [, indent, old = ""] = PREFIX.exec(l.text), from = l.from + indent.length;
    return { from, to: from + old.length, insert: on ? "" : wanted(i) };
  });
  const set = state.changes(changes);
  view.dispatch({ changes: set, selection: state.selection.map(set, 1), userEvent: "input" });
  view.focus();
  return true;
};

const link = (view) => {
  const { from, to } = view.state.selection.main, text = view.state.sliceDoc(from, to);
  const isUrl = /^https?:\/\/\S+$/.test(text), insert = isUrl ? `[](${text})` : `[${text}]()`;
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + (isUrl || !text ? 1 : text.length + 3) }, userEvent: "input" });
  view.focus();
  return true;
};

const block = (before, after, cursor) => (view) => {
  const line = view.state.doc.lineAt(view.state.selection.main.to);
  const lead = line.text.trim() ? "\n\n" : "";
  const at = line.to;
  view.dispatch({ changes: { from: at, insert: lead + before + after }, selection: { anchor: at + lead.length + cursor }, userEvent: "input", scrollIntoView: true });
  view.focus();
  return true;
};

export const tools = {
  undo: { name: "Deshacer", icon: "Undo2", key: "Mod-z", run: (v) => { undo(v); v.focus(); } },
  redo: { name: "Rehacer", icon: "Redo2", key: "Mod-y", run: (v) => { redo(v); v.focus(); } },
  find: { name: "Buscar y reemplazar", icon: "TextSearch", key: "Mod-f", run: openSearchPanel },
  line: { name: "Ir a la línea…", icon: "CornerDownRight", key: "Mod-Alt-g", run: gotoLine },
};

export const formats = [
  { name: "Negrita", icon: "Bold", key: "Mod-b", run: wrap("**"), bubble: true },
  { name: "Cursiva", icon: "Italic", key: "Mod-i", run: wrap("*"), bubble: true },
  { name: "Tachado", icon: "Strikethrough", key: "Mod-Shift-x", run: wrap("~~"), bubble: true },
  { name: "Código", icon: "Code", key: "Mod-e", run: wrap("`"), bubble: true },
  { name: "Enlace", icon: "Link", key: "Mod-Shift-k", run: link, bubble: true },
  { name: "Título", icon: "Heading2", key: "Mod-Alt-2", run: prefix("## "), bubble: true },
  { name: "Título principal", icon: "Heading1", key: "Mod-Alt-1", run: prefix("# ") },
  { name: "Subtítulo", icon: "Heading3", key: "Mod-Alt-3", run: prefix("### ") },
  { name: "Lista", icon: "List", key: "Mod-Shift-8", run: prefix("- ") },
  { name: "Lista numerada", icon: "ListOrdered", key: "Mod-Shift-7", run: prefix("1. ") },
  { name: "Tarea", icon: "ListChecks", key: "Mod-Shift-9", run: prefix("- [ ] ") },
  { name: "Cita", icon: "Quote", key: "Mod-Shift-.", run: prefix("> ") },
  { name: "Tabla", icon: "Table", run: block("| Columna | Columna |\n| --- | --- |\n| ", " |  |\n", 48) },
  { name: "Línea separadora", icon: "SeparatorHorizontal", run: block("---", "\n\n", 5) },
  { name: "Bloque de código", icon: "SquareCode", run: block("```", "\n\n```\n", 3) },
];

// Las imágenes incrustadas son miles de letras: se muestran como una etiqueta.
class Embedded extends WidgetType {
  constructor(size) { super(); this.size = size; }
  eq(other) { return other.size === this.size; }
  toDOM() { return Object.assign(document.createElement("span"), { className: "cm-embedded", textContent: `imagen incrustada, ${Math.max(1, Math.round(this.size * 0.75 / 1024))} KB` }); }
}
const embedded = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.find(view); }
  update(u) { if (u.docChanged || u.viewportChanged) this.decorations = this.find(u.view); }
  find({ state, viewport }) {
    const found = [];
    for (let pos = viewport.from; pos <= viewport.to;) {
      const line = state.doc.lineAt(pos), m = /^\[[^\]]*\]: (?=data:image\/)/.exec(state.sliceDoc(line.from, Math.min(line.to, line.from + 300)));
      if (m) found.push(Decoration.replace({ widget: new Embedded(line.length) }).range(line.from + m[0].length, line.to));
      pos = line.to + 1;
    }
    return Decoration.set(found);
  }
}, { decorations: (p) => p.decorations, provide: (p) => EditorView.atomicRanges.of((v) => v.plugin(p)?.decorations ?? Decoration.none) });

const bubble = StateField.define({
  create: () => null,
  update(_, tr) {
    const r = tr.state.selection.main;
    if (r.empty || !tr.state.sliceDoc(r.from, Math.min(r.to, r.from + 500)).trim()) return null;
    return { pos: r.from, above: true, create: bubbleView };
  },
  provide: (f) => showTooltip.from(f),
});
function bubbleView(view) {
  const dom = document.createElement("div");
  dom.className = "bubble";
  for (const f of formats.filter((f) => f.bubble)) dom.append(formatButton(f, () => view));
  return { dom, offset: { x: 0, y: 6 } };
}
export function formatButton(f, view) {
  const b = document.createElement("button");
  b.className = "icon"; b.type = "button"; b.ariaLabel = f.name;
  b.title = f.key ? `${f.name} (${f.key.replace("Mod", "Ctrl").replace("Shift", "Mayús").replaceAll("-", " ").toUpperCase().replace("CTRL", "Ctrl").replace("MAYÚS", "Mayús").replace("ALT", "Alt")})` : f.name;
  b.append(icon(f.icon));
  b.onmousedown = (e) => e.preventDefault(); // conserva la selección y el teclado
  b.onclick = () => f.run(view());
  return b;
}

// Al escribir [[ propone los documentos de la carpeta.
const linkCompletion = (names) => (context) => {
  const m = context.matchBefore(/\[\[[^\[\]|#\n]*$/);
  if (!m) return null;
  const apply = (view, c, from, to) => {
    const closed = view.state.sliceDoc(to, to + 2) === "]]";
    view.dispatch({ changes: { from, to, insert: c.label + (closed ? "" : "]]") }, selection: { anchor: from + c.label.length + 2 }, userEvent: "input.complete" });
  };
  return { from: m.from + 2, options: names().map((n) => ({ ...n, apply })), validFor: /^[^\[\]|#\n]*$/ };
};

export function createEditor(parent, { onChange, onCursor, onImages, linkNames }) {
  const extensions = [
    history(), drawSelection(), dropCursor(), EditorView.lineWrapping, phrases, search({ top: true }),
    highlightSelectionMatches({ minSelectionLength: 3 }),
    markdown({ base: markdownLanguage, codeLanguages: languages }), syntaxHighlighting(colors),
    placeholder("Escribe algo…"), bubble, embedded,
    autocompletion({ override: [linkCompletion(linkNames)], icons: false }),
    EditorView.domEventHandlers({
      paste(e, view) {
        const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
        const text = e.clipboardData.getData("text/plain").trim(), r = view.state.selection.main;
        if (images.length && !text) { e.preventDefault(); onImages(images); return true; }
        // Pegar una URL sobre un texto lo convierte en enlace.
        if (!r.empty && /^https?:\/\/\S+$/.test(text) && !/[\n\[\]]|^https?:/.test(view.state.sliceDoc(r.from, r.to))) {
          e.preventDefault();
          view.dispatch(view.state.replaceSelection(`[${view.state.sliceDoc(r.from, r.to)}](${text})`), { userEvent: "input.paste" });
          return true;
        }
      },
      drop(e) {
        const images = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
        if (images.length) { e.preventDefault(); onImages(images); return true; }
      },
    }),
    EditorView.contentAttributes.of({ spellcheck: "true", autocapitalize: "sentences", "aria-label": "Texto en Markdown" }),
    keymap.of([{ key: "Mod-Alt-g", run: gotoLine }, ...formats.filter((f) => f.key).map((f) => ({ key: f.key, run: f.run, preventDefault: true })), ...markdownKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) onChange(u);
      if (u.docChanged || u.selectionSet) onCursor(u.state);
    }),
  ];
  const view = new EditorView({ parent, state: EditorState.create({ extensions }) });
  return {
    view,
    text: () => view.state.doc.toString(),
    // Estado nuevo: el historial de deshacer no cruza de un documento a otro.
    load: (doc) => view.setState(EditorState.create({ doc, extensions })),
    restore: (state) => view.setState(state),
    insert(text, atEnd = "") {
      const { from, to } = view.state.selection.main, end = view.state.doc.length;
      const changes = [{ from, to, insert: text }];
      if (atEnd) changes.push({ from: end, insert: atEnd });
      view.dispatch({ changes, selection: { anchor: from + text.length }, userEvent: "input", scrollIntoView: true });
      view.focus();
    },
    // Cambio externo en el mismo documento: conserva cursor e historial.
    replace: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
  };
}
