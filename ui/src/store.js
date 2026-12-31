// Dónde viven los documentos. Misma interfaz en todas partes:
//  · apps (escritorio y móvil): archivos .md reales, a través de Rust
//  · web: IndexedDB en el navegador
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";

export const native = "__TAURI_INTERNALS__" in window;
export const mobile = native && /Android|iPhone|iPad/i.test(navigator.userAgent) || native && navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform);

const nativeStore = {
  list: () => invoke("list_docs"),
  read: (key) => invoke("read_doc", { path: key }),
  write: (key, text, expected) => invoke("write_doc", { path: key, text, expected }),
  create: (name, text) => invoke("create_doc", { name, text }),
  rename: (key, name) => invoke("rename_doc", { path: key, name }),
  remove: (key) => invoke("delete_doc", { path: key }),
  open: () => invoke("open_file"),
  pickFolder: () => invoke("pick_folder"),
  exportFile: (name, text) => invoke("export_file", { name, text }),
  saveAs: (name, text) => invoke("save_as", { name, text }),
  // Copia la imagen junto al documento, en «imagenes/», y devuelve su ruta relativa.
  addImage: async (key, file) => ({ src: await invoke("save_image", new Uint8Array(await file.arrayBuffer()), { headers: { doc: encodeURIComponent(key), name: encodeURIComponent(file.name || "imagen.png") } }) }),
  copyImage: async (key, path) => ({ src: await invoke("copy_image", { doc: key, path }) }),
  onImage: (fn) => listen("drop-image", (e) => fn(e.payload)),
  initial: () => invoke("initial_file"),
  onOpen: (fn) => listen("open-file", (e) => fn(e.payload)),
  openLink: (url) => openUrl(url),
  imageSrc(src, key) {
    const path = decodeURIComponent(src.split(/[?#]/)[0]);
    const absolute = /^([a-z]:[\\/]|\/)/i.test(path);
    return convertFileSrc(absolute ? path : key.replace(/[^\\/]*$/, "") + path);
  },
  show: (dark) => mobile ? null : invoke("show_window", { dark }),
  // Actualización automática: solo en el escritorio.
  updates: mobile ? null : { download: () => invoke("update_download"), restart: () => invoke("update_restart"), discard: () => invoke("update_discard"), finish: () => invoke("finish") },
  get window() { return mobile ? null : getCurrentWindow(); },
};

let db;
const dataUrl = (file) => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => fail(r.error); r.readAsDataURL(file); });
const tx = (mode, run) => new Promise((ok, fail) => {
  const t = db.transaction("docs", mode), req = run(t.objectStore("docs"));
  t.oncomplete = () => ok(req?.result);
  t.onerror = t.onabort = () => fail(t.error);
});
const openDb = () => new Promise((ok, fail) => {
  const r = indexedDB.open("nebula-mark", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("docs", { keyPath: "key" });
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});
const webStore = {
  async list() {
    db ??= await openDb();
    const files = (await tx("readonly", (s) => s.getAll())).map(({ key, name, modified }) => ({ key, name, modified, dir: "" }));
    return { name: "Documentos", files };
  },
  async read(key) {
    const d = await tx("readonly", (s) => s.get(key));
    if (!d) throw "El documento ya no existe";
    return d;
  },
  // Lectura y escritura en la misma transacción, por si hay dos pestañas.
  write: (key, text, expected) => new Promise((ok, fail) => {
    const t = db.transaction("docs", "readwrite"), s = t.objectStore("docs"), modified = Date.now();
    let error;
    s.get(key).onsuccess = (e) => {
      const d = e.target.result;
      if (!d) error = "missing";
      else if (expected != null && d.modified !== expected) error = "conflict";
      else s.put({ ...d, text, modified });
    };
    t.oncomplete = () => error ? fail(error) : ok(modified);
    t.onerror = t.onabort = () => fail(String(t.error));
  }),
  async create(name, text) {
    const key = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    const taken = new Set((await this.list()).files.map((f) => f.name));
    let free = name;
    for (let n = 2; taken.has(free); n++) free = `${name} ${n}`;
    await tx("readwrite", (s) => s.put({ key, name: free, text, modified: Date.now() }));
    return key;
  },
  async rename(key, name) {
    await tx("readwrite", (s) => { const r = s.get(key); r.onsuccess = () => r.result && s.put({ ...r.result, name }); return r; });
    return key;
  },
  remove: (key) => tx("readwrite", (s) => s.delete(key)),
  open: () => new Promise((ok) => {
    const input = Object.assign(document.createElement("input"), { type: "file", accept: ".md,.markdown,.txt,text/markdown,text/plain" });
    input.multiple = true;
    input.onchange = async () => { const keys = []; for (const f of input.files) keys.push(await webStore.importFile(f)); ok(keys); };
    input.oncancel = () => ok([]);
    input.click();
  }),
  importFile: async (file) => webStore.create(file.name.replace(/\.(md|markdown|txt)$/i, ""), await file.text()),
  async exportFile(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return true;
  },
  // En el navegador la imagen viaja dentro del propio documento, reducida.
  async addImage(_, file) {
    if (file.type === "image/svg+xml" || file.type === "image/gif") return { data: await dataUrl(file) };
    const bmp = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL("image/webp", 0.85) };
  },
  initial: async () => null,
  onOpen() {},
  onImage() {},
  openLink: (url) => window.open(url, "_blank", "noopener"),
  imageSrc: (src) => src,
  window: null,
};

export const store = native ? nativeStore : webStore;
