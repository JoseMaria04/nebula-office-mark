import { init, render } from "./engine.js";
import { createEditor, formats, tools, formatButton } from "./editor.js";
import { createPreview } from "./preview.js";
import { icon } from "./icons.js";
import { store, native, mobile } from "./store.js";
import { welcome } from "./welcome.js";
import { createTree, openMenu, pathOf } from "./tree.js";
import { fold, findFolded, relink, resolvePath } from "./text.js";
import { version, downloads, findUpdate } from "./updates.js";

const $ = (s) => document.querySelector(s);
const root = document.documentElement;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const small = matchMedia("(max-width: 760px)");
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const ui = { sidebar: $("#sidebar"), name: $("#doc-name"), state: $("#save-state"), pane: $("#preview"), page: $("#page"), panes: $("#panes"), divider: $("#divider") };

// ── Preferencias ─────────────────────────────────────────────
const prefs = { theme: "auto", mode: "split", sidebar: "open", split: 50, font: "sans", last: null, tabs: [], toolbar: "on", zoom: 1, updates: true, skipped: null, side: 272, sort: "name", root: undefined, open: [], spaces: {} };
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
function confirm(text, action, danger = true) {
  const d = $("#confirm");
  d.querySelector("p").textContent = text;
  const yes = d.querySelector("[value=yes]");
  yes.textContent = action; yes.className = danger ? "danger" : "primary";
  d.returnValue = "no";
  d.showModal();
  return new Promise((ok) => d.addEventListener("close", () => ok(d.returnValue === "yes"), { once: true }));
}

// ── Documento abierto ────────────────────────────────────────
let current = null; // { key, name, modified, crlf, bom, dirty }
let library = { name: "", root: undefined, home: true, entries: [], files: [], partial: false };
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
  linkNames() {
    const count = new Map();
    for (const f of library.files) count.set(fold(f.name), (count.get(fold(f.name)) ?? 0) + 1);
    return library.files.map((f) => ({ label: count.get(fold(f.name)) > 1 && f.dir ? `${f.dir}/${f.name}` : f.name, detail: f.dir || undefined }));
  },
});
const preview = createPreview(ui.pane, ui.page, {
  onLink: (target, how) => followLink(target, how).catch(failed("No se pudo abrir")),
  findImage: (target) => { const e = resolveLink(target, true); return e?.kind === "image" ? e : null; },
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
        doc.key = await createNear(old, doc.name, text);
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
  await createNear(doc.key, `${doc.name} (tu versión)`, text);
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
  const box = $("#tabs"), nameOf = (key) => key === current?.key ? current.name : entryOf(key)?.name ?? names.get(key) ?? "Documento";
  const repeated = (name) => prefs.tabs.filter((k) => nameOf(k) === name).length > 1;
  box.hidden = prefs.tabs.length < 2;
  box.replaceChildren(...prefs.tabs.map((key) => {
    const name = nameOf(key), dir = entryOf(key)?.dir;
    const open_ = element("button", { title: dir ? `${dir}/${name}` : name, onclick: () => open(key).catch(missingTab(key)) }, name);
    if (dir && repeated(name)) open_.append(element("small", {}, dir.split("/").at(-1)));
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
  const i = prefs.tabs.indexOf(key);
  if (i < 0) return;
  if (key === current?.key && prefs.tabs.length === 1) {
    if (!await settled()) return;
    prefs.tabs = []; kept.delete(key);
    return clear();
  }
  if (key === current?.key) {
    await open(prefs.tabs[i + 1] ?? prefs.tabs[i - 1]);
    if (key === current?.key) return; // no se pudo guardar y se ha cancelado
  }
  prefs.tabs = prefs.tabs.filter((k) => k !== key);
  kept.delete(key); save(); drawTabs();
}
function nextTab(step) {
  const n = prefs.tabs.length;
  if (current && n > 1) open(prefs.tabs[(prefs.tabs.indexOf(current.key) + step + n) % n]).catch(failed("No se pudo abrir"));
}

// Sin `tab`, el documento ocupa la pestaña actual, como al navegar por una web.
async function load(key, tab = false) {
  const { text, modified, name } = await store.read(key);
  names.set(key, name);
  if (!prefs.tabs.includes(key)) {
    const i = tab || !current ? -1 : prefs.tabs.indexOf(current.key);
    if (i < 0) prefs.tabs.push(key); else prefs.tabs[i] = key;
  }
  if (!moving && trail[step] !== key) { trail = [...trail.slice(0, step + 1), key].slice(-100); step = trail.length - 1; }
  delete root.dataset.empty;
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
  const dir = entryOf(key)?.dir;
  if (dir !== undefined) { target = dir; expandTo(dir); }
  drawDocs();
  tree.reveal(key);
}
// Guarda lo pendiente. false si no se pudo y se prefiere seguir donde estaba.
async function settled() {
  await saveNow();
  return !current?.dirty || confirm("No se han podido guardar los últimos cambios. ¿Seguir y perderlos?", "Descartar cambios");
}
async function open(key, tab = false) {
  if (current?.key === key) return closeDrawer();
  if (!await settled()) return;
  stash();
  await load(key, tab);
  // De los documentos sin pestaña solo se recuerdan los últimos.
  for (const k of [...kept.keys()].filter((k) => !prefs.tabs.includes(k)).slice(0, -20)) kept.delete(k);
  closeDrawer();
}
// Ningún documento abierto.
function clear() {
  current = null; outline = [];
  loading = true; editor.load(""); loading = false;
  root.dataset.empty = "on";
  document.title = "Mark"; ui.name.value = "";
  $("#empty-text").textContent = library.files.length ? "Elige un documento de la carpeta para empezar." : `«${library.name}» no tiene documentos todavía.`;
  $("#empty-open").hidden = !store.pickFolder;
  prefs.last = null; save();
  drawOutline(); drawDocs();
}

// ── Atrás y adelante ─────────────────────────────────────────
let trail = [], step = -1, moving = false;
async function travel(by) {
  const key = trail[step + by];
  if (!key) return;
  moving = true;
  try { await open(key); if (current?.key === key) step += by; }
  catch (e) { trail.splice(step + by, 1); if (by < 0) step--; failed("No se pudo abrir")(e); }
  finally { moving = false; drawDocs(); }
}
async function openExternal(keys) {
  if (!keys?.length) return;
  for (const key of [keys].flat()) await open(key, true).catch(failed("No se pudo abrir"));
  await refresh();
}
async function create(dir = target) {
  if (typeof dir !== "string") dir = target;
  // Si ya hay una hoja en blanco abierta ahí, se usa esa.
  if (!current || editor.text() || !/^Sin título( \d+)?$/.test(current.name) || entryOf(current.key)?.dir !== dir) {
    if (!await settled()) return;
    const key = await store.create(dirKey(dir), "Sin título", "");
    await refresh();
    await open(key, true);
  }
  closeDrawer();
  if (mode === "read") setMode("edit", false);
  editor.view.focus();
}
async function createFolder(dir = target) {
  if (typeof dir !== "string") dir = target;
  const key = await store.createFolder(dirKey(dir) ?? library.root, "Carpeta nueva");
  showSearch("");
  if (dir) expandTo(dir);
  await refresh();
  const made = entryOf(key);
  if (made) target = pathOf(made);
  tree.reveal(key); tree.rename(key);
}

// ── Mover, renombrar y eliminar ──────────────────────────────
const within = (entry) => entry.kind !== "dir" ? [entry] : library.entries.filter((e) => e === entry || `${e.dir}/`.startsWith(`${pathOf(entry)}/`));
// `change` hace la operación y devuelve la clave nueva. Las pestañas, el
// historial y las carpetas desplegadas siguen a lo que se ha movido.
async function relocate(entry, change) {
  await saveNow();
  if (current?.dirty) throw "hay cambios sin guardar";
  const before = within(entry), oldPath = pathOf(entry), chosen = target, key = await change();
  const next = (k) => k === entry.key ? key : before.some((e) => e.key === k) && k.startsWith(entry.key) ? key + k.slice(entry.key.length) : k;
  for (const k of [...prefs.tabs]) if (next(k) !== k) retab(k, next(k));
  trail = trail.map(next);
  if (current) current.key = next(current.key);
  await refresh();
  const moved = entryOf(key);
  if (entry.kind === "dir" && moved) {
    const path = pathOf(moved), follow = (p) => `${p}/`.startsWith(`${oldPath}/`) ? path + p.slice(oldPath.length) : p;
    prefs.open = prefs.open.map(follow); target = follow(chosen);
  }
  if (current?.key === key) {
    const doc = await store.read(key);
    current.name = ui.name.value = doc.name; current.modified = doc.modified;
    document.title = `${doc.name} – Mark`;
    if (moved) target = moved.dir;
  }
  save(); drawDocs();
  return key;
}
async function rename() {
  const name = ui.name.value.trim();
  if (!current || !name || name === current.name) { ui.name.value = current?.name ?? ""; return; }
  const key = current.key, entry = entryOf(key) ?? { key, name: current.name, ext: "md", dir: "", kind: "doc" };
  try { await relocate(entry, () => store.rename(key, name)); }
  catch (e) { ui.name.value = current.name; failed("No se pudo renombrar")(e); }
}
async function move(entry, dir) {
  try {
    const key = await relocate(entry, () => store.move(entry.key, dirKey(dir) ?? library.root));
    if (entry.kind === "doc" && dir !== entry.dir) {
      const doc = await store.read(key), text = relink(doc.text, entry.dir, dir);
      if (text !== doc.text) { await store.write(key, text, doc.modified); await sync(); }
    }
    if (dir) expandTo(dir);
    drawDocs(); tree.reveal(key);
  } catch (e) { failed("No se pudo mover")(e); await refresh(); }
}
function chooseFolder(entry) {
  const inside = entry.kind === "dir" ? `${pathOf(entry)}/` : null;
  const folders = library.entries.filter((e) => e.kind === "dir" && !(inside && `${pathOf(e)}/`.startsWith(inside))).map(pathOf).sort((a, b) => a.localeCompare(b, "es"));
  openPalette(["", ...folders].filter((d) => d !== entry.dir).map((d) => ({ name: d || library.name, icon: "Folder", note: "", run: () => move(entry, d) })), `Mover «${entry.name}» a…`);
}
async function remove(entry) {
  const forever = !native || mobile, what = entry.kind === "dir" ? `la carpeta «${entry.name}» y todo lo que contiene` : `«${entry.name}»`;
  if (!await confirm(`¿Eliminar ${what}? ${forever ? "Se borrará para siempre." : "Irá a la papelera."}`, "Eliminar")) return;
  const gone = new Set(within(entry).map((e) => e.key));
  const here = current && gone.has(current.key);
  try {
    if (here) { clearTimeout(saveTimer); await saving; }
    await store.remove(entry.key);
  } catch (e) { return failed("No se pudo eliminar")(e); }
  const at = prefs.tabs.indexOf(current?.key);
  for (const k of gone) kept.delete(k);
  const after = prefs.tabs.slice(at + 1).find((k) => !gone.has(k)) ?? prefs.tabs.slice(0, Math.max(0, at)).findLast((k) => !gone.has(k));
  prefs.tabs = prefs.tabs.filter((k) => !gone.has(k));
  step -= trail.slice(0, step + 1).filter((k) => gone.has(k)).length;
  trail = trail.filter((k) => !gone.has(k));
  if (`${target}/`.startsWith(`${pathOf(entry)}/`)) target = entry.dir;
  if (here) current = null;
  save();
  await refresh();
  if (!here) return;
  if (after) await load(after).catch((e) => { missingTab(after)(e); clear(); }); else clear();
}

// ── Carpeta abierta ──────────────────────────────────────────
let target = ""; // carpeta donde se crean los documentos nuevos
let byKey = new Map();
const entryOf = (key) => byKey.get(key);
const dirKey = (dir) => dir ? library.entries.find((e) => e.kind === "dir" && pathOf(e) === dir)?.key ?? null : null;
const expandTo = (dir) => { const open = new Set(prefs.open); for (let d = dir; d; d = d.replace(/\/?[^/]*$/, "")) open.add(d); prefs.open = [...open]; save(); };
async function createNear(key, name, text) {
  const dir = dirKey(entryOf(key)?.dir);
  return dir ? store.create(dir, name, text).catch(() => store.create(null, name, text)) : store.create(null, name, text);
}
// Una lectura detrás de otra: la última siempre es la que queda.
let refreshing = Promise.resolve();
function refresh() {
  const next = refreshing.catch(() => {}).then(async () => {
    const found = await store.list();
    library = { ...found, files: found.entries.filter((e) => e.kind === "doc") };
    byKey = new Map(library.entries.map((e) => [e.key, e]));
    if (target && !dirKey(target)) target = "";
    drawDocs();
  });
  return (refreshing = next);
}
// Cada carpeta recuerda sus pestañas y lo que tenía desplegado.
async function enter() {
  if (prefs.root !== undefined) prefs.spaces[prefs.root] = { tabs: prefs.tabs, last: prefs.last, open: prefs.open };
  const { tabs, last, open } = prefs.spaces[library.root] ?? { tabs: [], last: null, open: [] };
  delete prefs.spaces[library.root];
  prefs.spaces = Object.fromEntries(Object.entries(prefs.spaces).slice(-12));
  Object.assign(prefs, { root: library.root, tabs, last, open }); save();
  trail = []; step = -1; target = ""; current = null;
  showSearch("");
  await openSomething(last);
}
async function openSomething(wanted) {
  const readme = library.files.find((f) => !f.dir && /^(readme|léeme|leeme|index|índice)$/i.test(f.name))?.key;
  const fallback = library.home ? library.files.toSorted((a, b) => b.modified - a.modified)[0]?.key : readme;
  for (const key of [wanted, prefs.tabs.at(-1), fallback]) {
    if (!key) continue;
    try { return await load(key); } catch (e) { console.warn(e); prefs.tabs = prefs.tabs.filter((k) => k !== key); }
  }
  clear();
}
async function switchFolder(path) {
  if (!await settled()) return;
  stash();
  try { await store.openFolder(path); } catch (e) { return failed("No se pudo abrir la carpeta")(e); }
  $("#tree-note").textContent = "Leyendo la carpeta…"; $("#tree-note").hidden = false;
  await refresh();
  if (library.root !== prefs.root) await enter();
  setSidebar("open");
}
async function pickFolder() {
  const path = await store.pickFolder();
  if (path !== null) await switchFolder(path || null);
}
async function folderMenu() {
  const { left, bottom } = $("#btn-folder").getBoundingClientRect();
  const others = (await store.folders()).filter((f) => f.path !== library.root).slice(0, 8);
  openMenu([
    ...(store.pickFolder ? [{ name: "Abrir carpeta…", icon: "FolderOpen", run: () => pickFolder().catch(failed("No se pudo abrir la carpeta")) }] : []),
    ...(library.home ? [] : [{ name: "Mis documentos", icon: "House", run: () => switchFolder(null) }]),
    ...(others.length ? ["|", { title: "Recientes" }, ...others.map((f) => ({ name: f.name, hint: native ? f.path : "", icon: "Folder", run: () => switchFolder(f.path) })), "|"] : ["|"]),
    { name: prefs.sort === "name" ? "Ordenar por fecha" : "Ordenar por nombre", icon: "ArrowUpDown", run: toggleSort },
    { name: "Plegar todo", icon: "FoldVertical", run: collapse },
    ...(store.reveal ? [{ name: "Mostrar en el explorador", icon: "SquareArrowOutUpRight", run: () => store.reveal(library.root).catch(failed("No se pudo mostrar")) }] : []),
  ], left, bottom + 4);
}
const toggleSort = () => { prefs.sort = prefs.sort === "name" ? "modified" : "name"; save(); drawDocs(); };
const collapse = () => { prefs.open = []; save(); drawDocs(); };
function entryMenu(entry, x, y) {
  if (!entry) return openMenu([
    { name: "Nuevo documento", icon: "FilePlus", run: () => act(() => create("")) },
    { name: "Nueva carpeta", icon: "FolderPlus", run: () => act(() => createFolder("")) },
  ], x, y);
  const path = pathOf(entry);
  openMenu([
    ...(entry.kind === "dir" ? [
      { name: "Nuevo documento aquí", icon: "FilePlus", run: () => act(() => create(path)) },
      { name: "Nueva carpeta aquí", icon: "FolderPlus", run: () => act(() => createFolder(path)) },
    ] : entry.kind === "doc" ? [
      { name: "Abrir en otra pestaña", icon: "Plus", run: () => open(entry.key, true).catch(failed("No se pudo abrir")) },
      { name: "Copiar enlace [[…]]", icon: "Link", run: () => act(async () => { await navigator.clipboard.writeText(`[[${entry.name}]]`); toast("Enlace copiado"); }) },
    ] : [
      ...(current ? [{ name: "Insertar en el documento", icon: "Image", run: () => { if (mode === "read") setMode("edit", false); editor.insert(`![[${entry.name}]]`); } }] : []),
    ]),
    "|",
    { name: "Renombrar", icon: "Pencil", run: () => tree.rename(entry.key) },
    { name: "Mover a…", icon: "FolderInput", run: () => chooseFolder(entry) },
    ...(store.reveal ? [{ name: "Mostrar en el explorador", icon: "SquareArrowOutUpRight", run: () => store.reveal(entry.key).catch(failed("No se pudo mostrar")) }] : []),
    "|",
    { name: "Eliminar", icon: "Trash2", danger: true, run: () => remove(entry) },
  ], x, y);
}
const act = (run) => Promise.resolve().then(run).catch(failed("No se pudo completar"));
async function viewImage(entry) {
  const box = $("#viewer"), img = box.querySelector("img");
  img.src = await store.fileSrc(entry.key); img.alt = entry.name;
  box.querySelector("span").textContent = pathOf(entry);
  box.showModal();
}

// ── Enlaces entre documentos ─────────────────────────────────
function resolveLink(link, wiki) {
  const path = link.split("#")[0].trim().replaceAll("\\", "/"), here = entryOf(current?.key)?.dir ?? "";
  const same = (e, p) => { const full = fold(pathOf(e)); return full === p || e.kind === "doc" && full.slice(0, -e.ext.length - 1) === p; };
  const files = library.entries.filter((e) => e.kind !== "dir");
  const exact = resolvePath(here, path), byPath = exact && files.find((e) => same(e, fold(exact)));
  if (byPath || !wiki) return byPath || null;
  // [[Nota]] vale desde cualquier carpeta; si hay varias, la más cercana.
  const p = fold(path.replace(/^\/+/, "")), near = (e) => (e.dir === here ? 0 : 1 + e.dir.split("/").length);
  return files.filter((e) => same(e, p) || same({ ...e, dir: e.dir.split("/").slice(-p.split("/").length + 1 || Infinity).join("/") }, p)).sort((a, b) => near(a) - near(b))[0] ?? null;
}
async function followLink(link, { wiki = false, tab = false } = {}) {
  const place = link.includes("#") ? link.slice(link.indexOf("#") + 1).trim() : "";
  if (link.split("#")[0].trim()) {
    const entry = resolveLink(link, wiki);
    if (entry?.kind === "image") return viewImage(entry);
    if (entry) await open(entry.key, tab);
    else {
      const path = link.split("#")[0].trim(), name = path.split("/").at(-1).replace(/\.(md|markdown|txt)$/i, "");
      if (!wiki && (!/\.(md|markdown|txt)$/i.test(path) || resolvePath(entryOf(current?.key)?.dir ?? "", path) === null)) return toast(`«${path}» no está en la carpeta o Mark no puede abrirlo`);
      if (!await confirm(`«${name}» no existe todavía. ¿Crearlo?`, "Crear", false)) return;
      if (!await settled()) return;
      const here = entryOf(current?.key)?.dir ?? "", dir = path.includes("/") ? resolvePath(wiki ? "" : here, path.replace(/\/?[^/]*$/, "")) : here;
      const key = await store.create(dirKey(dir) ?? dirKey(here), name, "");
      await refresh();
      return open(key, tab);
    }
  }
  const heading = place && outline.find((h) => h.id === place || fold(h.text) === fold(place));
  if (heading) requestAnimationFrame(() => goToHeading(heading));
}

// ── Buscar en la carpeta ─────────────────────────────────────
let searchTimer, searchTurn = 0;
function showSearch(text) { $("#search").value = text; search(); }
function search() {
  const query = $("#search").value.trim(), turn = ++searchTurn;
  clearTimeout(searchTimer);
  $("#tree").hidden = !!query; $("#found").hidden = !query;
  drawNote();
  if (!query) { $("#found").replaceChildren(); return drawDocs(); }
  if (!$("#found").childElementCount) $("#found").replaceChildren(element("li", { className: "empty" }, "Buscando…"));
  searchTimer = setTimeout(async () => {
    let found;
    try { found = await store.search(query); } catch (e) { return failed("No se pudo buscar")(e); }
    if (turn === searchTurn) drawFound(fold(query), found);
  }, 180);
}
function marked(text, query) {
  const at = findFolded(text, query);
  return at ? [text.slice(0, at[0]), element("mark", {}, text.slice(...at)), text.slice(at[1])] : [text];
}
function drawFound(query, found) {
  const hits = new Map(found.map((f) => [f.key, f]));
  const named = library.files.filter((f) => fold(f.name).includes(query));
  const all = [...named, ...found.map((f) => entryOf(f.key)).filter((e) => e && !named.includes(e))].slice(0, 200);
  const go = (e, line) => async (ev) => {
    try { await open(e.key, ev.ctrlKey || ev.metaKey); if (line !== undefined) goToLine(line); } catch (x) { failed("No se pudo abrir")(x); }
  };
  $("#found").replaceChildren(...all.flatMap((e) => {
    const f = hits.get(e.key), row = element("button", { className: "row", title: pathOf(e), onclick: go(e, f?.hits[0].line) }, ...marked(e.name, query));
    if (e.dir) row.append(element("small", {}, e.dir));
    const rest = f ? f.total - f.hits.length : 0;
    return [element("li", {}, row), ...(f?.hits ?? []).map((h) => element("li", {}, element("button", { className: "row hit", title: `Línea ${h.line + 1}`, onclick: go(e, h.line) }, ...marked(h.text, query)))),
      ...(rest ? [element("li", { className: "empty" }, `y ${rest} más`)] : [])];
  }), ...(all.length ? [] : [element("li", { className: "empty" }, "Sin resultados")]));
}
function goToLine(line) {
  leader = null; topLine = line;
  const { doc } = editor.view.state;
  if (mode !== "read") {
    editor.view.dispatch({ selection: { anchor: doc.line(Math.min(line + 1, doc.lines)).from } });
    requestAnimationFrame(() => scrollEditor(Math.max(0, line - 3)));
  }
  if (mode !== "edit") requestAnimationFrame(() => preview.scrollToLine(line, doc.lines));
}
// Al volver a la ventana se recogen los cambios hechos con otros programas.
async function sync() {
  await refresh();
  if (!current || current.dirty) return;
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
const tree = createTree($("#tree"), {
  expanded: () => new Set(prefs.open),
  onOpen: (e, tab) => e.kind === "image" ? act(() => viewImage(e)) : open(e.key, tab).catch(failed("No se pudo abrir")),
  onToggle(e) {
    const path = pathOf(e), open = prefs.open.includes(path);
    prefs.open = open ? prefs.open.filter((p) => p !== path) : [...prefs.open, path];
    target = open ? e.dir : path;
    save(); drawDocs();
  },
  onMenu: entryMenu,
  onMove: move,
  onRename: (e, name) => relocate(e, () => store.rename(e.key, name)).catch(failed("No se pudo renombrar")),
  onRemove: remove,
});
function drawNote() {
  const note = $("#tree-note"), text = library.partial ? "Hay demasiados archivos: solo se muestra una parte." : library.entries.length ? "" : "Aquí no hay documentos todavía.";
  note.textContent = text; note.hidden = !text || !!$("#search").value.trim();
}
function drawDocs() {
  drawTabs();
  $("#library-name").textContent = library.name;
  $("#btn-folder").title = native && library.root ? library.root : "Cambiar de carpeta";
  tree.draw({ entries: library.entries, current: current?.key, sort: prefs.sort });
  drawNote();
  const entry = entryOf(current?.key), out = $("#outside");
  $("#crumbs").hidden = !entry?.dir;
  $("#crumbs bdi").textContent = entry?.dir ? `${entry.dir.replaceAll("/", " / ")} /` : "";
  out.hidden = !current || !!entry || library.root === undefined;
  if (!out.hidden) {
    const row = element("button", { className: "row", title: current.key }, current.name, element("small", {}, "fuera de la carpeta"));
    row.setAttribute("aria-current", true);
    out.replaceChildren(element("li", {}, row));
  }
  $("#btn-back").disabled = step < 1;
  $("#btn-forward").disabled = step >= trail.length - 1;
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
  if (!current) return;
  if (mode === "read") setMode("edit", false);
  for (const f of files) {
    try { insertImage(f.name, await store.addImage(current.key, f)); } catch (e) { failed("No se pudo insertar la imagen")(e); }
  }
}
function pickImage() {
  if (!current) return;
  const input = Object.assign(document.createElement("input"), { type: "file", accept: "image/*", multiple: true });
  input.onchange = () => addImages([...input.files]);
  input.click();
}
async function saveAs() {
  if (!current) return;
  const key = await store.saveAs(`${current.name}.md`, editor.text());
  if (key) { kept.delete(key); await refresh(); if (key === current.key) await load(key); else await openExternal(key); toast("Guardado"); }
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
  if (!current) return;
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
const drafts = [
  cmd("Nuevo documento", "Plus", create, native ? "Mod+N" : "Mod+Alt+N"),
  cmd(native && !mobile ? "Abrir archivo…" : "Importar archivo…", "FileText", async () => openExternal(await store.open()), "Mod+O"),
  ...(store.pickFolder ? [cmd("Abrir carpeta…", "FolderOpen", pickFolder, "Mod+Shift+O")] : []),
  cmd("Nueva carpeta", "FolderPlus", () => { setSidebar("open"); return createFolder(); }),
  cmd("Mis documentos", "House", () => switchFolder(null)),
  cmd("Buscar en la carpeta", "Search", () => { setSidebar("open"); $("#search").focus(); $("#search").select(); }, "Mod+Shift+F"),
  cmd("Atrás", "ArrowLeft", () => travel(-1), isMac ? "Mod+Alt+←" : "Alt+←"),
  cmd("Adelante", "ArrowRight", () => travel(1), isMac ? "Mod+Alt+→" : "Alt+→"),
  cmd("Mover documento a…", "FolderInput", () => { const e = entryOf(current.key); return e ? chooseFolder(e) : toast("El documento está fuera de la carpeta"); }),
  cmd("Ordenar por nombre o por fecha", "ArrowUpDown", toggleSort),
  cmd("Plegar todas las carpetas", "FoldVertical", collapse),
  cmd("Insertar imagen…", "Image", pickImage, "Mod+Shift+I"),
  ...(native && !mobile ? [cmd("Guardar como…", "SaveAll", saveAs, "Mod+Shift+S")] : []),
  ...Object.values(tools).map((t) => cmd(t.name, t.icon, () => { if (mode === "read") setMode("edit", false); t.run(editor.view); }, t.key.replaceAll("-", "+"))),
  cmd("Cerrar pestaña", "X", () => closeTab(current.key), native ? "Mod+W" : ""),
  cmd("Vista: editar", "Pencil", () => setMode("edit"), "Mod+1"),
  cmd("Vista: dividir", "Columns2", () => setMode("split"), "Mod+2"),
  cmd("Vista: leer", "Eye", () => setMode("read"), "Mod+3"),
  cmd("Modo concentración", "Focus", toggleFocus, "Mod+."),
  cmd("Mostrar u ocultar la carpeta", "PanelLeft", toggleSidebar, "Mod+\\"),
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
];
// Sin documento abierto solo quedan las órdenes que no lo necesitan.
const free = /^(Nuev|Abrir|Importar|Mis doc|Buscar (en la carpeta|act)|Atrás|Adelante|Ordenar|Plegar|Mostrar|Vista|Tema|Texto|Lectura|Activar|Modo)/;
const commands = drafts.map((c) => ({ ...c, free: free.test(c.name), run: () => Promise.resolve().then(c.run).catch(failed("No se pudo completar")) }));

const keyLabel = (k) => small.matches ? "" : k.replace("Mod", isMac ? "⌘" : "Ctrl").replace("Shift", isMac ? "⇧" : "Mayús").replace("Alt", isMac ? "⌥" : "Alt").replace(/\b[a-z]$/, (c) => c.toUpperCase());
const palette = $("#palette"), input = $("#palette-input"), results = $("#palette-list");
let items = [], selected = 0, choices = null;
// Con `options` sirve para elegir una de ellas.
function openPalette(options = null, hint = "Busca un documento, título o comando") {
  if (palette.open) return palette.close();
  choices = Array.isArray(options) ? options : null;
  input.placeholder = choices ? hint : "Busca un documento, título o comando";
  input.value = ""; filter(); palette.showModal(); input.focus();
}
function filter() {
  const q = fold(input.value.trim()).split(/\s+/).filter(Boolean);
  const recent = library.files.toSorted((a, b) => b.modified - a.modified);
  const all = choices ?? [
    ...recent.map((f) => ({ name: f.name, icon: "FileText", note: f.dir || "Documento", run: (tab) => open(f.key, tab).catch(failed("No se pudo abrir")), doc: true, path: pathOf(f) })),
    ...outline.map((h) => ({ name: h.text, icon: "Hash", note: "En esta página", run: () => goToHeading(h), heading: true })),
    ...commands.filter((c) => current || c.free).map((c) => ({ ...c, note: c.key ? keyLabel(c.key) : "" })),
  ];
  items = q.length ? all.filter((i) => q.every((w) => fold(i.path ?? i.name).includes(w))).slice(0, 60)
    : choices ? all.slice(0, 200) : [...all.filter((i) => i.doc).slice(0, 4), ...all.filter((i) => !i.doc && !i.heading)];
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
function choose(i, tab = false) { const it = items[i]; if (!it) return; palette.close(); it.run(tab); }
input.addEventListener("input", filter);
input.addEventListener("keydown", (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step && items.length) { e.preventDefault(); select((selected + step + items.length) % items.length); }
  if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); choose(selected, e.ctrlKey || e.metaKey); }
});
palette.addEventListener("click", (e) => { if (e.target === palette) palette.close(); });

const run = (name) => { const c = commands.find((c) => c.name === name); if (current || c.free) return c.run(); };
addEventListener("keydown", (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (e.key === "Escape" && root.dataset.focus === "on" && !palette.open) return toggleFocus();
  if (e.altKey && (isMac ? e.metaKey : !e.ctrlKey) && !e.shiftKey && /^Arrow(Left|Right)$/.test(e.key) && !document.querySelector("dialog[open]")) {
    e.preventDefault(); e.stopPropagation();
    return travel(e.key === "ArrowLeft" ? -1 : 1);
  }
  if (!mod) return;
  const k = e.key.toLowerCase();
  const go = (fn) => { e.preventDefault(); e.stopPropagation(); fn(); };
  const busy = !!document.querySelector("dialog[open]");
  if (k === "tab" && !busy) return go(() => nextTab(e.shiftKey ? -1 : 1));
  if (!e.altKey && !busy && (k === "+" || k === "=")) return go(() => setZoom(prefs.zoom + 0.1));
  if (e.shiftKey) {
    if (busy || e.altKey) return;
    if (k === "i") return go(pickImage);
    if (k === "o" && store.pickFolder) return go(() => run("Abrir carpeta…"));
    if (k === "f") return go(() => run("Buscar en la carpeta"));
    if (k === "s") return go(() => run(native && !mobile ? "Guardar como…" : "Guardar una copia .md"));
    return;
  }
  if (k === "k" && (palette.open || !busy)) return go(() => openPalette());
  if (busy) return;
  if (k === "s") return go(async () => { await saveNow(); if (current && !current.dirty) showState("Guardado"); });
  if (k === "n" && (native || e.altKey)) return go(() => run("Nuevo documento"));
  if (e.altKey) return;
  if (k === "o") return go(commands[1].run);
  if (k === "w" && native) return go(() => current && closeTab(current.key));
  if (k === "-") return go(() => setZoom(prefs.zoom - 0.1));
  if (k === "0") return go(() => setZoom(1));
  if (k === "p" && !mobile) return go(print);
  if (k === "f" && current && !editor.view.hasFocus) return go(() => run("Buscar y reemplazar"));
  if (k === ".") return go(toggleFocus);
  if (k === "\\") return go(toggleSidebar);
  if ("123".includes(k)) return go(() => setMode(["edit", "split", "read"][k - 1]));
}, true);

// ── Conexión de la interfaz ──────────────────────────────────
for (const b of document.querySelectorAll("[data-icon]")) { b.append(icon(b.dataset.icon)); if (b.ariaLabel) b.title ||= b.ariaLabel; }
for (const b of document.querySelectorAll(".modes button")) b.onclick = () => setMode(b.dataset.mode);
$("#btn-sidebar").onclick = toggleSidebar;
$("#scrim").onclick = closeDrawer;
$("#btn-palette").onclick = () => openPalette();
$("#btn-new").onclick = () => run("Nuevo documento");
$("#btn-open").onclick = () => store.pickFolder ? run("Abrir carpeta…") : commands[1].run();
if (!store.pickFolder) $("#btn-open").title = $("#btn-open").ariaLabel = "Importar archivo";
$("#btn-new-folder").onclick = () => run("Nueva carpeta");
$("#btn-folder").onclick = () => act(folderMenu);
$("#btn-back").onclick = () => travel(-1);
$("#btn-forward").onclick = () => travel(1);
$("#empty-new").onclick = () => run("Nuevo documento");
$("#empty-open").onclick = () => run("Abrir carpeta…");
$("#search").addEventListener("input", search);
$("#search").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { showSearch(""); if (current) editor.view.focus(); }
  if (e.key === "ArrowDown") { e.preventDefault(); $("#search").value.trim() ? $("#found .row")?.focus() : tree.focus(); }
});
$("#found").addEventListener("keydown", (e) => {
  const by = { ArrowDown: 1, ArrowUp: -1 }[e.key], rows = [...$("#found").querySelectorAll(".row")], i = rows.indexOf(document.activeElement) + by;
  if (by) { e.preventDefault(); (rows[i] ?? (i < 0 ? $("#search") : null))?.focus(); }
});
$("#viewer").addEventListener("click", (e) => { if (e.target.tagName !== "IMG") $("#viewer").close(); });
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

const grip = $("#grip"), setSide = (w) => { prefs.side = Math.round(Math.min(560, innerWidth * 0.6, Math.max(210, w))); root.style.setProperty("--side-w", `${prefs.side}px`); };
grip.onpointerdown = (e) => { grip.setPointerCapture(e.pointerId); grip.classList.add("drag"); };
grip.onpointermove = (e) => { if (grip.classList.contains("drag")) setSide(e.clientX - ui.sidebar.getBoundingClientRect().left + 4); };
grip.onlostpointercapture = () => { grip.classList.remove("drag"); save(); };
grip.ondblclick = () => { setSide(272); save(); };
grip.onkeydown = (e) => { const d = { ArrowLeft: -12, ArrowRight: 12 }[e.key]; if (d) { setSide(prefs.side + d); save(); } };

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
    const item = e.dataTransfer.items[0], isFolder = item?.webkitGetAsEntry?.()?.isDirectory;
    if (isFolder && item.getAsFileSystemHandle) {
      e.preventDefault(); e.stopPropagation();
      return act(async () => switchFolder(await store.adopt(await item.getAsFileSystemHandle())));
    }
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
setSide(prefs.side);
root.dataset.toolbar = prefs.toolbar;
root.dataset.sidebar = small.matches ? "closed" : prefs.sidebar;
// La ventana sale ya dibujada, pero sin esperar a que se lea una carpeta enorme.
let shown = false;
const show = () => { if (!shown) { shown = true; store.show?.(root.dataset.theme === "dark")?.catch(console.error); } };
setTimeout(show, 700);
try {
  await init();
  setMode(small.matches ? "edit" : prefs.mode, false);
  const paused = await store.resume?.();
  $("#tree-note").textContent = "Leyendo la carpeta…"; $("#tree-note").hidden = false;
  await refresh();
  const wanted = await store.initial();
  if (prefs.root === undefined) {
    if (library.home && !library.files.length && !wanted) { prefs.last = await store.create(null, "Bienvenida", welcome(small.matches)); await refresh(); }
    prefs.root = library.root; save();
    await openSomething(prefs.last);
  } else if (prefs.root !== library.root) await enter();
  else await openSomething(prefs.last);
  if (wanted) await openExternal(wanted);
  if (paused) showUpdate(`¿Volver a «${paused.name}»?`, "El navegador pide permiso otra vez.", "Abrir", async () => { $("#update").replaceChildren(); await switchFolder(paused.path); });
  store.onFolder(switchFolder);
  store.onOpen(openExternal);
  store.onImage(async (path) => { try { insertImage(path.split(/[\\/]/).pop(), await store.copyImage(current.key, path)); } catch (e) { failed("No se pudo insertar la imagen")(e); } });
} catch (e) { failed("Mark no pudo arrancar")(e); }
show();
if (!native && "serviceWorker" in navigator && isSecureContext) navigator.serviceWorker.register("sw.js").catch(console.error);
checkUpdates();
setInterval(() => checkUpdates(), updateEvery + 1000);
