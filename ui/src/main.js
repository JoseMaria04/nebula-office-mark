import { init, render } from "./engine.js";
import { createEditor, formats, tools, formatButton } from "./editor.js";
import { createPreview } from "./preview.js";
import { icon } from "./icons.js";
import { store, native, mobile } from "./store.js";
import { welcome } from "./welcome.js";
import { version, downloads, findUpdate } from "./updates.js";

const $ = (s) => document.querySelector(s);
const root = document.documentElement;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const small = matchMedia("(max-width: 760px)");
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const ui = { sidebar: $("#sidebar"), name: $("#doc-name"), state: $("#save-state"), pane: $("#preview"), page: $("#page"), panes: $("#panes"), divider: $("#divider") };

// ── Preferencias ─────────────────────────────────────────────
const prefs = { theme: "auto", mode: "split", sidebar: "open", split: 50, font: "sans", last: null, tabs: [], toolbar: "on", zoom: 1, updates: true, skipped: null };
try { Object.assign(prefs, JSON.parse(localStorage.nebulaMark ?? "{}")); } catch {}
const save = () => { try { localStorage.nebulaMark = JSON.stringify(prefs); } catch {} };

let mode;
function setMode(next, remember = true) {
  if (small.matches && next === "split") next = "edit";
  mode = next;
  if (remember && !small.matches) { prefs.mode = next; save(); }
  const line = topLine;
  root.dataset.mode = next;
  for (const b of document.querySelectorAll("[data-mode]:is(button)")) b.setAttribute("aria-pressed", b.dataset.mode === next);
  if (next !== "edit") flush();
  editor.view.requestMeasure();
  requestAnimationFrame(() => { scrollEditor(line); if (next !== "edit") preview.scrollToLine(line, editor.view.state.doc.lines); });
}
function setTheme(theme) {
  prefs.theme = theme; save(); applyTheme();
}
function applyTheme() {
  root.dataset.theme = prefs.theme === "auto" ? (systemDark.matches ? "dark" : "light") : prefs.theme;
  $("meta[name=theme-color]").content = getComputedStyle(root).getPropertyValue("--desk").trim();
}
const setSidebar = (s) => { root.dataset.sidebar = s; if (!small.matches) { prefs.sidebar = s; save(); } };
const toggleSidebar = () => setSidebar(root.dataset.sidebar === "open" ? "closed" : "open");
const closeDrawer = () => { if (small.matches) setSidebar("closed"); };
const setFont = (f) => { prefs.font = ui.page.dataset.font = f; save(); };
const toggleToolbar = () => { prefs.toolbar = root.dataset.toolbar = prefs.toolbar === "on" ? "off" : "on"; save(); };
const setZoom = (z) => { prefs.zoom = Math.round(Math.min(2, Math.max(0.7, z)) * 10) / 10; root.style.setProperty("--zoom", prefs.zoom); editor.view.requestMeasure(); save(); };
const toggleFocus = () => { root.dataset.focus = root.dataset.focus === "on" ? "off" : "on"; };

// ── Avisos ───────────────────────────────────────────────────
let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text; t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
}
const failed = (what) => (e) => { console.error(e); toast(`${what}: ${e?.message ?? e}`); };
function confirm(text, action) {
  const d = $("#confirm");
  d.querySelector("p").textContent = text;
  d.querySelector(".danger").textContent = action;
  d.returnValue = "no";
  d.showModal();
  return new Promise((ok) => d.addEventListener("close", () => ok(d.returnValue === "yes"), { once: true }));
}

// ── Documento abierto ────────────────────────────────────────
let current = null; // { key, name, modified, crlf, bom, dirty }
let library = { name: "Documentos", files: [] };
let outline = [];
let loading = false;

const editor = createEditor($("#text"), {
  onImages: addImages,
  onChange() {
    if (loading || !current) return;
    current.dirty = true;
    showState("Editado");
    schedulePreview();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 600);
  },
  onCursor: showCursor,
});
const preview = createPreview(ui.pane, ui.page, {
  onTask(n) {
    const line = editor.view.state.doc.line(n + 1), m = /\[([ xX])\]/.exec(line.text);
    if (m) editor.view.dispatch({ changes: { from: line.from + m.index + 1, to: line.from + m.index + 2, insert: m[1] === " " ? "x" : " " }, userEvent: "input" });
  },
});

function showCursor(state) {
  const head = state.selection.main.head, line = state.doc.lineAt(head);
  $("#stat-pos").textContent = `Lín. ${line.number}, col. ${head - line.from + 1}`;
}
function showState(text, error = false) {
  ui.state.textContent = text;
  ui.state.classList.toggle("error", error);
}

let saveTimer, saving = Promise.resolve();
function saveNow() {
  clearTimeout(saveTimer);
  return (saving = saving.then(async () => {
    const doc = current;
    if (!doc?.dirty) return;
    const plain = editor.text();
    const text = doc.bom + (doc.crlf ? plain.replaceAll("\n", "\r\n") : plain);
    doc.dirty = false;
    try {
      doc.modified = await store.write(doc.key, text, doc.modified);
      if (doc === current && !doc.dirty) showState("Guardado");
    } catch (e) {
      if (e === "conflict") return resolveConflict(doc, text);
      if (e === "missing") {
        const old = doc.key;
        doc.key = await store.create(doc.name, text);
        retab(old, doc.key);
        doc.modified = (await store.read(doc.key)).modified;
        prefs.last = doc.key; save();
        await refresh();
        return toast("El archivo ya no existía; se ha vuelto a crear");
      }
      doc.dirty = true;
      showState("Sin guardar", true);
      failed("No se pudo guardar")(e);
      throw e;
    }
  }).catch((e) => { console.error(e); if (current) current.dirty = true; }));
}
// Otro programa cambió el archivo: se conservan las dos versiones.
async function resolveConflict(doc, text) {
  await store.create(`${doc.name} (tu versión)`, text);
  await load(doc.key);
  await refresh();
  toast("El archivo cambió fuera de Mark. Tu versión está en una copia");
}

// ── Pestañas ─────────────────────────────────────────────────
// Cada una recuerda su cursor, su scroll y su historial de deshacer.
const kept = new Map();
function stash() {
  if (current) kept.set(current.key, { state: editor.view.state, modified: current.modified, line: topLine });
}
function retab(from, to) {
  prefs.tabs = prefs.tabs.map((k) => k === from ? to : k);
  if (kept.has(from)) { kept.set(to, kept.get(from)); kept.delete(from); }
  if (prefs.last === from) prefs.last = to;
  save();
}
function drawTabs() {
  const box = $("#tabs");
  box.hidden = prefs.tabs.length < 2;
  box.replaceChildren(...prefs.tabs.map((key) => {
    const name = key === current?.key ? current.name : library.files.find((f) => f.key === key)?.name ?? names.get(key) ?? "Documento";
    const open_ = element("button", { title: name, onclick: () => open(key).catch(missingTab(key)) }, name);
    open_.setAttribute("role", "tab");
    open_.setAttribute("aria-selected", key === current?.key);
    const tab = element("div", { className: key === current?.key ? "tab on" : "tab", onauxclick: (e) => { if (e.button === 1) closeTab(key); } }, open_,
      element("button", { className: "icon", ariaLabel: `Cerrar ${name}`, title: "Cerrar pestaña", onclick: () => closeTab(key) }, icon("X")));
    return tab;
  }));
  box.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
const names = new Map();
const missingTab = (key) => (e) => { failed("No se pudo abrir")(e); prefs.tabs = prefs.tabs.filter((k) => k !== key); save(); drawTabs(); };
async function closeTab(key) {
  if (prefs.tabs.length < 2) return;
  const i = prefs.tabs.indexOf(key);
  if (key === current?.key) {
    await open(prefs.tabs[i + 1] ?? prefs.tabs[i - 1]);
    if (key === current?.key) return; // no se pudo guardar y se ha cancelado
  }
  prefs.tabs = prefs.tabs.filter((k) => k !== key);
  kept.delete(key); save(); drawTabs();
}
function nextTab(step) {
  const n = prefs.tabs.length;
  if (n > 1) open(prefs.tabs[(prefs.tabs.indexOf(current.key) + step + n) % n]).catch(failed("No se pudo abrir"));
}

async function load(key) {
  const { text, modified, name } = await store.read(key);
  names.set(key, name);
  if (!prefs.tabs.includes(key)) prefs.tabs.push(key);
  const memory = kept.get(key)?.modified === modified ? kept.get(key) : null;
  const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
  current = { key, name, modified, bom, crlf: text.includes("\r\n"), dirty: false };
  loading = true;
  if (memory) editor.restore(memory.state); else editor.load(text.slice(bom.length).replace(/\r\n?/g, "\n"));
  loading = false;
  editor.view.scrollDOM.scrollTop = 0; topLine = 0;
  ui.name.value = name;
  document.title = `${name} – Mark`;
  if (memory) { leader = null; requestAnimationFrame(() => { scrollEditor(memory.line); if (mode !== "edit") preview.scrollToLine(memory.line, editor.view.state.doc.lines); }); }
  showState("");
  showCursor(editor.view.state);
  prefs.last = key; save();
  flush();
  drawDocs();
}
async function open(key) {
  if (current?.key === key) return closeDrawer();
  await saveNow();
  if (current?.dirty && !await confirm("No se han podido guardar los últimos cambios. ¿Abrir el otro documento y perderlos?", "Descartar cambios")) return;
  stash();
  await load(key);
  closeDrawer();
}
async function openExternal(keys) {
  if (!keys?.length) return;
  for (const key of [keys].flat()) await open(key).catch(failed("No se pudo abrir"));
  await refresh();
}
async function create() {
  // Si ya hay una hoja en blanco abierta, se usa esa.
  if (!current || editor.text() || !/^Sin título( \d+)?$/.test(current.name)) {
    await saveNow();
    const key = await store.create("Sin título", "");
    await refresh();
    await open(key);
  }
  closeDrawer();
  if (mode === "read") setMode("edit", false);
  editor.view.focus();
}
async function rename() {
  const name = ui.name.value.trim();
  if (!current || !name || name === current.name) { ui.name.value = current?.name ?? ""; return; }
  await saveNow();
  try {
    const old = current.key;
    current.key = await store.rename(old, name);
    retab(old, current.key);
    const doc = await store.read(current.key);
    current.name = ui.name.value = doc.name;
    current.modified = doc.modified;
    document.title = `${doc.name} – Mark`;
    prefs.last = current.key; save();
  } catch (e) { ui.name.value = current.name; failed("No se pudo renombrar")(e); }
  refresh();
}
async function remove(file) {
  const where = !native || mobile ? "Se borrará para siempre." : "Irá a la papelera.";
  if (!await confirm(`¿Eliminar «${file.name}»? ${where}`, "Eliminar")) return;
  try {
    if (current?.key === file.key) { clearTimeout(saveTimer); await saving; }
    await store.remove(file.key);
    kept.delete(file.key);
    prefs.tabs = prefs.tabs.filter((k) => k !== file.key); save();
  } catch (e) { return failed("No se pudo eliminar")(e); }
  await refresh();
  if (current?.key === file.key) {
    current = null;
    const next = prefs.tabs.at(-1) ?? library.files[0]?.key ?? await store.create("Sin título", "");
    await refresh();
    await load(next);
  }
}
async function refresh() {
  library = await store.list();
  drawDocs();
}
// Al volver a la ventana se recogen los cambios hechos con otros programas.
async function sync() {
  if (!current) return;
  await refresh();
  if (current.dirty) return;
  const doc = current;
  const disk = await store.read(doc.key).catch(() => null);
  if (!disk || doc !== current || doc.dirty || disk.modified === doc.modified) return;
  doc.modified = disk.modified;
  doc.crlf = disk.text.includes("\r\n");
  loading = true;
  editor.replace(disk.text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n"));
  loading = false;
  flush();
}

// ── Vista previa ─────────────────────────────────────────────
let previewTimer, cost = 0;
// Con documentos enormes se espera un poco en vez de frenar la escritura.
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(flush, cost < 12 ? 0 : Math.min(cost * 3, 400));
}
function flush() {
  clearTimeout(previewTimer);
  if (!current) return;
  const t0 = performance.now();
  try {
    const doc = render(editor.text());
    if (mode !== "edit") preview.update(doc.blocks, current.key);
    outline = doc.outline;
    drawOutline();
    const n = doc.stats.words.toLocaleString("es");
    $("#stat-words").textContent = `${n} ${doc.stats.words === 1 ? "palabra" : "palabras"} · ${doc.stats.minutes} min`;
  } catch (e) { console.error("Vista previa:", e); }
  cost = performance.now() - t0;
}

// ── Scroll sincronizado ──────────────────────────────────────
let topLine = 0, leader = null;
const scroller = editor.view.scrollDOM;
for (const [el, who] of [[scroller, "editor"], [ui.pane, "preview"]])
  for (const type of ["wheel", "pointerdown", "touchstart", "keydown"]) el.addEventListener(type, () => { leader = who; }, { passive: true });
const atEnd = (el) => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 2;

function editorTopLine() {
  const { view } = editor, y = scroller.getBoundingClientRect().top - view.documentTop;
  if (y <= 0) return 0;
  const b = view.lineBlockAtHeight(y);
  return view.state.doc.lineAt(b.from).number - 1 + Math.min(1, (y - b.top) / b.height);
}
function scrollEditor(line) {
  const { view } = editor, n = Math.min(Math.floor(line), view.state.doc.lines - 1);
  if (line <= 0) { scroller.scrollTop = 0; return; }
  const b = view.lineBlockAt(view.state.doc.line(n + 1).from);
  scroller.scrollTop += view.documentTop - scroller.getBoundingClientRect().top + b.top + (line - n) * b.height;
}
scroller.addEventListener("scroll", () => {
  if (leader === "preview" || mode === "read") return;
  topLine = editorTopLine();
  if (mode === "split") atEnd(scroller) ? ui.pane.scrollTop = ui.pane.scrollHeight : preview.scrollToLine(topLine, editor.view.state.doc.lines);
}, { passive: true });
ui.pane.addEventListener("scroll", () => {
  if (leader !== "preview" || mode === "edit") return;
  topLine = preview.topLine(editor.view.state.doc.lines);
  if (mode === "split") atEnd(ui.pane) ? scroller.scrollTop = scroller.scrollHeight : scrollEditor(topLine);
}, { passive: true });

// ── Barra lateral ────────────────────────────────────────────
const element = (tag, props, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
function drawDocs() {
  drawTabs();
  $("#library-name").textContent = library.name;
  const files = [...library.files];
  if (current && !files.some((f) => f.key === current.key)) files.unshift({ key: current.key, name: current.name, dir: "fuera de la carpeta", outside: true });
  $("#doc-list").replaceChildren(...files.map((f) => {
    const row = element("button", { className: "row", title: f.name, onclick: () => open(f.key).catch(failed("No se pudo abrir")) }, f.name);
    if (f.dir) row.append(element("small", {}, f.dir));
    row.setAttribute("aria-current", f.key === current?.key);
    if (f.outside) return element("li", {}, row);
    return element("li", {}, row, element("button", { className: "icon", ariaLabel: `Eliminar ${f.name}`, title: "Eliminar", onclick: () => remove(f) }, icon("Trash2")));
  }));
}
let outlineKey = "";
function drawOutline() {
  const id = JSON.stringify(outline.map((h) => [h.level, h.text]));
  if (id === outlineKey) return;
  outlineKey = id;
  const min = Math.min(...outline.map((h) => h.level));
  $("#outline").replaceChildren(...(outline.length ? outline.map((h, i) => {
    const row = element("button", { className: "row", title: h.text, onclick: () => goToHeading(outline[i]) }, h.text || "(sin texto)");
    row.style.setProperty("--depth", h.level - min);
    return element("li", {}, row);
  }) : [element("li", { className: "empty" }, "Los títulos aparecerán aquí")]));
}
function goToHeading(h) {
  leader = null;
  closeDrawer();
  if (mode !== "read") {
    editor.view.dispatch({ selection: { anchor: editor.view.state.doc.line(h.line + 1).to } });
    scrollEditor(h.line);
    if (!small.matches) editor.view.focus();
  }
  if (mode !== "edit") preview.goTo(h.id);
}

// ── Imágenes ─────────────────────────────────────────────────
const altText = (name) => (name ?? "").replace(/\.[^.]*$/, "").replace(/[\[\]\\]/g, "") || "imagen";
function insertImage(name, { src, data }) {
  if (src) return editor.insert(`![${altText(name)}](${encodeURI(src).replace(/[()]/g, (c) => c === "(" ? "%28" : "%29")})`);
  let id = altText(name).toLowerCase(), n = 2;
  const text = editor.text(), base = id;
  while (text.includes(`[${id}]:`)) id = `${base}-${n++}`;
  editor.insert(`![${altText(name)}][${id}]`, `${text.endsWith("\n") ? "" : "\n"}\n[${id}]: ${data}\n`);
}
async function addImages(files) {
  if (mode === "read") setMode("edit", false);
  for (const f of files) {
    try { insertImage(f.name, await store.addImage(current.key, f)); } catch (e) { failed("No se pudo insertar la imagen")(e); }
  }
}
function pickImage() {
  const input = Object.assign(document.createElement("input"), { type: "file", accept: "image/*", multiple: true });
  input.onchange = () => addImages([...input.files]);
  input.click();
}
async function saveAs() {
  const key = await store.saveAs(`${current.name}.md`, editor.text());
  if (key) { kept.delete(key); if (key === current.key) await load(key); else await openExternal(key); toast("Guardado"); }
}

// ── Exportar ─────────────────────────────────────────────────
async function exportHtml() {
  const css = await (await fetch("preview.css")).text();
  const wasEdit = mode === "edit";
  if (wasEdit) { mode = "read"; flush(); mode = "edit"; }
  const title = element("i", {}, current.name).innerHTML;
  const html = `<!doctype html>\n<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>\n<style>${css}\nbody{margin:0;padding:56px 22px;background:var(--paper)}</style></head>\n<body><article class="prose" data-font="${prefs.font}">${preview.html()}</article></body></html>\n`;
  if (await store.exportFile(`${current.name}.html`, html)) toast("HTML exportado");
}
async function exportMd() {
  if (await store.exportFile(`${current.name}.md`, editor.text())) toast("Copia guardada");
}
async function print() {
  if (mode === "edit") { mode = "read"; flush(); mode = "edit"; }
  const theme = root.dataset.theme;
  root.dataset.theme = "light";
  window.print();
  root.dataset.theme = theme;
}

// ── Versiones nuevas ─────────────────────────────────────────
const updateEvery = 6 * 60 * 60 * 1000;
let checkedAt = 0;
let ready = null; // Versión ya descargada, que se instala al cerrar.
function showUpdate(title, detail, action, run, dismissed) {
  const box = $("#update"), text = document.createElement("p"), name = document.createElement("strong");
  const go = document.createElement("button"), close = document.createElement("button");
  name.textContent = title; text.append(name, detail);
  go.className = "primary"; go.textContent = action;
  go.onclick = () => Promise.resolve().then(run).catch(failed("No se pudo actualizar"));
  close.className = "icon"; close.ariaLabel = "Cerrar aviso"; close.title = close.ariaLabel; close.append(icon("X"));
  close.onclick = () => { dismissed?.(); box.replaceChildren(); };
  box.replaceChildren(text, go, close);
}
const saved = async () => { await saveNow(); if (current?.dirty) throw Error("hay cambios sin guardar"); };
// Devuelve false si este paquete no se actualiza solo (.deb, .rpm, móvil o web).
async function download(asked) {
  if (!store.updates || !prefs.updates) return false;
  try {
    const got = await store.updates.download();
    if (!got) { if (asked) toast(`Tienes la última versión (${version})`); return true; }
    if (!prefs.updates) { store.updates.discard(); return true; } // Se desactivó mientras descargaba.
    if (asked) toast(`Mark ${got} está lista: se instalará al cerrar`);
    if (got !== ready) showUpdate(`Mark ${got} está lista`, "Se instalará sola al cerrar la app.", "Reiniciar ahora", async () => { await saved(); await store.updates.restart(); });
    ready = got;
    return true;
  } catch (e) { console.info("Sin actualización automática:", e); return false; }
}
async function checkUpdates(asked = false) {
  if (!asked && (!prefs.updates || Date.now() - checkedAt < updateEvery)) return;
  checkedAt = Date.now();
  try {
    if (await download(asked)) return;
    const found = await findUpdate();
    if (!found) { if (asked) toast(`Tienes la última versión (${version})`); return; }
    if (!asked && found === prefs.skipped) return;
    const skip = () => { prefs.skipped = found; save(); };
    if (native) showUpdate("Hay una versión nueva de Mark", `Tienes la ${version} y ya está la ${found}.`, "Descargar", () => store.openLink(downloads), skip);
    else showUpdate("Hay una versión nueva de Mark", `Recarga para usar la ${found}. Tus documentos se conservan.`, "Recargar", async () => { await saved(); location.reload(); }, skip);
  } catch (e) {
    if (asked) failed("No se pudo comprobar")(e); // Sin conexión no se molesta: se vuelve a mirar más tarde.
  }
}
function toggleUpdates() {
  prefs.updates = !prefs.updates; save();
  toast(prefs.updates ? "Mark se mantendrá al día" : "Mark ya no buscará versiones nuevas");
  if (prefs.updates) { checkedAt = 0; return checkUpdates(); }
  ready = null; $("#update").replaceChildren();
  return store.updates?.discard();
}

// ── Comandos y paleta ────────────────────────────────────────
const cmd = (name, ico, run, key) => ({ name, icon: ico, run, key });
const commands = [
  cmd("Nuevo documento", "Plus", create, native ? "Mod+N" : "Mod+Alt+N"),
  cmd(native && !mobile ? "Abrir archivo…" : "Importar archivo…", "FileText", async () => openExternal(await store.open()), "Mod+O"),
  cmd("Insertar imagen…", "Image", pickImage, "Mod+Shift+I"),
  ...(native && !mobile ? [cmd("Guardar como…", "SaveAll", saveAs, "Mod+Shift+S"), cmd("Cambiar carpeta de documentos…", "FolderOpen", async () => { if (await store.pickFolder()) refresh(); })] : []),
  ...Object.values(tools).map((t) => cmd(t.name, t.icon, () => { if (mode === "read") setMode("edit", false); t.run(editor.view); }, t.key.replaceAll("-", "+"))),
  cmd("Cerrar pestaña", "X", () => closeTab(current.key), native ? "Mod+W" : ""),
  cmd("Vista: editar", "Pencil", () => setMode("edit"), "Mod+1"),
  cmd("Vista: dividir", "Columns2", () => setMode("split"), "Mod+2"),
  cmd("Vista: leer", "Eye", () => setMode("read"), "Mod+3"),
  cmd("Modo concentración", "Focus", toggleFocus, "Mod+."),
  cmd("Mostrar u ocultar documentos", "PanelLeft", toggleSidebar, "Mod+\\"),
  cmd("Mostrar u ocultar herramientas", "PanelTop", toggleToolbar),
  cmd("Texto más grande", "AArrowUp", () => setZoom(prefs.zoom + 0.1), "Mod++"),
  cmd("Texto más pequeño", "AArrowDown", () => setZoom(prefs.zoom - 0.1), "Mod+-"),
  cmd("Texto a tamaño normal", "Type", () => setZoom(1), "Mod+0"),
  cmd("Tema claro", "SunMoon", () => setTheme("light")),
  cmd("Tema oscuro", "SunMoon", () => setTheme("dark")),
  cmd("Tema del sistema", "SunMoon", () => setTheme("auto")),
  cmd("Lectura con serifa o sin ella", "Type", () => setFont(prefs.font === "serif" ? "sans" : "serif")),
  cmd("Exportar como HTML", "FileCode", exportHtml),
  cmd("Guardar una copia .md", "Download", exportMd),
  ...(mobile ? [] : [cmd("Imprimir o guardar como PDF", "Printer", print, "Mod+P")]),
  cmd("Buscar actualizaciones", "Download", () => checkUpdates(true)),
  cmd("Activar o desactivar actualizaciones", "Download", toggleUpdates),
  ...formats.map((f) => cmd(f.name, f.icon, () => { if (mode === "read") setMode("edit", false); f.run(editor.view); }, f.key?.replaceAll("-", "+"))),
].map((c) => ({ ...c, run: () => Promise.resolve().then(c.run).catch(failed("No se pudo completar")) }));

const keyLabel = (k) => small.matches ? "" : k.replace("Mod", isMac ? "⌘" : "Ctrl").replace("Shift", isMac ? "⇧" : "Mayús").replace("Alt", isMac ? "⌥" : "Alt").replace(/\b[a-z]$/, (c) => c.toUpperCase());
const fold = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const palette = $("#palette"), input = $("#palette-input"), results = $("#palette-list");
let items = [], selected = 0;
function openPalette() {
  if (palette.open) return palette.close();
  input.value = ""; filter(); palette.showModal(); input.focus();
}
function filter() {
  const q = fold(input.value.trim()).split(/\s+/).filter(Boolean);
  const all = [
    ...library.files.map((f) => ({ name: f.name, icon: "FileText", note: f.dir || "Documento", run: () => open(f.key).catch(failed("No se pudo abrir")), doc: true })),
    ...outline.map((h) => ({ name: h.text, icon: "Hash", note: "En esta página", run: () => goToHeading(h), heading: true })),
    ...commands.map((c) => ({ ...c, note: c.key ? keyLabel(c.key) : "" })),
  ];
  items = q.length ? all.filter((i) => q.every((w) => fold(i.name).includes(w))).slice(0, 60)
    : [...all.filter((i) => i.doc).slice(0, 4), ...all.filter((i) => !i.doc && !i.heading)];
  selected = 0;
  results.replaceChildren(...(items.length ? items.map((it, i) => {
    const li = element("li", { id: `opt-${i}`, role: "option", onclick: () => choose(i), onpointermove: () => i !== selected && select(i) }, icon(it.icon), element("span", {}, it.name), element("small", {}, it.note));
    return li;
  }) : [element("li", { className: "empty" }, "Sin resultados")]));
  select(0);
}
function select(i) {
  selected = i;
  [...results.children].forEach((li, n) => li.setAttribute("aria-selected", items.length > 0 && n === i));
  input.setAttribute("aria-activedescendant", items.length ? `opt-${i}` : "");
  results.children[i]?.scrollIntoView({ block: "nearest" });
}
function choose(i) { const it = items[i]; if (!it) return; palette.close(); it.run(); }
input.addEventListener("input", filter);
input.addEventListener("keydown", (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step && items.length) { e.preventDefault(); select((selected + step + items.length) % items.length); }
  if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); choose(selected); }
});
palette.addEventListener("click", (e) => { if (e.target === palette) palette.close(); });

const run = (name) => commands.find((c) => c.name === name).run();
addEventListener("keydown", (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (e.key === "Escape" && root.dataset.focus === "on" && !palette.open) return toggleFocus();
  if (!mod) return;
  const k = e.key.toLowerCase();
  const go = (fn) => { e.preventDefault(); e.stopPropagation(); fn(); };
  const busy = palette.open || $("#confirm").open;
  if (k === "tab" && !busy) return go(() => nextTab(e.shiftKey ? -1 : 1));
  if (!e.altKey && !busy && (k === "+" || k === "=")) return go(() => setZoom(prefs.zoom + 0.1));
  if (e.shiftKey) {
    if (busy || e.altKey) return;
    if (k === "i") return go(pickImage);
    if (k === "s") return go(() => run(native && !mobile ? "Guardar como…" : "Guardar una copia .md"));
    return;
  }
  if (k === "k") return go(openPalette);
  if (palette.open || $("#confirm").open) return;
  if (k === "s") return go(async () => { await saveNow(); if (current && !current.dirty) showState("Guardado"); });
  if (k === "n" && (native || e.altKey)) return go(() => run("Nuevo documento"));
  if (e.altKey) return;
  if (k === "o") return go(commands[1].run);
  if (k === "w" && native) return go(() => closeTab(current.key));
  if (k === "-") return go(() => setZoom(prefs.zoom - 0.1));
  if (k === "0") return go(() => setZoom(1));
  if (k === "p" && !mobile) return go(print);
  if (k === "f" && !editor.view.hasFocus) return go(() => run("Buscar y reemplazar"));
  if (k === ".") return go(toggleFocus);
  if (k === "\\") return go(toggleSidebar);
  if ("123".includes(k)) return go(() => setMode(["edit", "split", "read"][k - 1]));
}, true);

// ── Conexión de la interfaz ──────────────────────────────────
for (const b of document.querySelectorAll("[data-icon]")) { b.append(icon(b.dataset.icon)); if (b.ariaLabel) b.title ||= b.ariaLabel; }
for (const b of document.querySelectorAll(".modes button")) b.onclick = () => setMode(b.dataset.mode);
$("#btn-sidebar").onclick = toggleSidebar;
$("#scrim").onclick = closeDrawer;
$("#btn-palette").onclick = openPalette;
$("#btn-new").onclick = () => run("Nuevo documento");
$("#btn-open").onclick = () => commands[1].run();
$("#btn-theme").onclick = () => setTheme(root.dataset.theme === "dark" ? "light" : "dark");
ui.name.addEventListener("change", rename);
ui.name.addEventListener("keydown", (e) => {
  if (e.key === "Escape") ui.name.value = current.name;
  if (e.key === "Enter" || e.key === "Escape") { ui.name.blur(); if (mode !== "read") editor.view.focus(); }
});
const image = { name: "Insertar imagen", icon: "Image", key: "Mod-Shift-i", run: pickImage };
const buttons = (names) => names.map((n) => n === "|" ? document.createElement("i") : formatButton(n === "Imagen" ? image : tools[n] ?? formats.find((f) => f.name === n), () => editor.view));
$("#toolbar").append(...buttons(["undo", "redo", "|", "Título principal", "Título", "Subtítulo", "|", "Negrita", "Cursiva", "Tachado", "Código", "Enlace", "|", "Lista", "Lista numerada", "Tarea", "Cita", "|", "Imagen", "Tabla", "Bloque de código", "Línea separadora", "|", "find"]));
$("#formatbar").append(...buttons(["undo", "redo", "Título", "Negrita", "Cursiva", "Lista", "Tarea", "Enlace", "Imagen", "Tabla", "Código", "Cita"]));

const setSplit = (v) => { prefs.split = Math.min(75, Math.max(25, v)); ui.panes.style.setProperty("--split", `${prefs.split}%`); };
ui.divider.onpointerdown = (e) => { ui.divider.setPointerCapture(e.pointerId); ui.divider.classList.add("drag"); };
ui.divider.onpointermove = (e) => {
  if (!ui.divider.classList.contains("drag")) return;
  const r = ui.panes.getBoundingClientRect();
  setSplit((e.clientX - r.left) / r.width * 100);
};
ui.divider.onlostpointercapture = () => { ui.divider.classList.remove("drag"); save(); };
ui.divider.ondblclick = () => { setSplit(50); save(); };
ui.divider.onkeydown = (e) => { const d = { ArrowLeft: -2, ArrowRight: 2 }[e.key]; if (d) { setSplit(prefs.split + d); save(); } };

systemDark.addEventListener("change", applyTheme);
small.addEventListener("change", () => { setSidebar(small.matches ? "closed" : prefs.sidebar); setMode(small.matches ? "edit" : prefs.mode); });
addEventListener("focus", () => sync().catch(console.error));
document.addEventListener("visibilitychange", () => { if (document.hidden) saveNow(); else checkUpdates(); });
// Con el teclado del móvil abierto, la app ocupa solo el espacio visible.
visualViewport?.addEventListener("resize", () => {
  if (!small.matches) return root.style.removeProperty("--vh");
  root.style.setProperty("--vh", `${visualViewport.height}px`);
  scrollTo(0, 0);
});

if (!native) {
  addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); });
  addEventListener("drop", async (e) => {
    const all = [...e.dataTransfer.files], files = all.filter((f) => /\.(md|markdown|txt)$/i.test(f.name));
    if (!all.length) return;
    const images = all.filter((f) => f.type.startsWith("image/"));
    e.preventDefault(); e.stopPropagation();
    if (images.length) return addImages(images);
    if (!files.length) return toast("Solo se pueden abrir archivos .md, .txt o imágenes");
    for (const f of files) await openExternal(await store.importFile(f));
  }, true);
  addEventListener("beforeunload", (e) => { if (current?.dirty) { saveNow(); e.preventDefault(); } });
}
if (store.window) {
  const win = store.window;
  $(".window").hidden = false;
  for (const b of document.querySelectorAll("[data-win]")) b.onclick = () => win[b.dataset.win]();
  win.onCloseRequested(async (e) => {
    await saveNow();
    if (current?.dirty && !await confirm("No se han podido guardar los últimos cambios. ¿Salir y perderlos?", "Salir sin guardar")) return e.preventDefault();
    if (ready) { e.preventDefault(); await store.updates.finish(); }
  });
}

// ── Arranque ─────────────────────────────────────────────────
applyTheme();
setFont(prefs.font);
setSplit(prefs.split);
setZoom(prefs.zoom);
root.dataset.toolbar = prefs.toolbar;
root.dataset.sidebar = small.matches ? "closed" : prefs.sidebar;
try {
  await init();
  setMode(small.matches ? "edit" : prefs.mode, false);
  await refresh();
  const wanted = await store.initial() ?? prefs.last;
  if (!library.files.length && !wanted) { await store.create("Bienvenida", welcome(small.matches)); await refresh(); }
  try { if (!wanted) throw 0; await load(wanted); }
  catch {
    if (!library.files.length) { await store.create("Sin título", ""); await refresh(); }
    await load(library.files[0].key);
  }
  store.onOpen(openExternal);
  store.onImage(async (path) => { try { insertImage(path.split(/[\\/]/).pop(), await store.copyImage(current.key, path)); } catch (e) { failed("No se pudo insertar la imagen")(e); } });
} catch (e) { failed("Mark no pudo arrancar")(e); }
store.show?.(root.dataset.theme === "dark")?.catch(console.error);
if (!native && "serviceWorker" in navigator && isSecureContext) navigator.serviceWorker.register("sw.js").catch(console.error);
checkUpdates();
setInterval(() => checkUpdates(), updateEvery + 1000);
