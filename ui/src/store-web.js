// Documentos en la web. Dos sitios con la misma interfaz:
//  · el navegador (IndexedDB), con carpetas propias
//  · una carpeta real del disco, en los navegadores que lo permiten (Chrome y Edge)
import { fold, searchText } from "./text.js";

const isDoc = /\.(md|markdown|txt)$/i, isImage = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const stem = (file) => file.replace(/\.[^.]*$/, "");
const extension = (file) => /\.([^.]*)$/.exec(file)?.[1].toLowerCase() ?? "";
const join = (dir, name) => dir ? `${dir}/${name}` : name;
const id = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
const safe = (name) => {
  const clean = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim().replace(/^\.+|\.+$/g, "").trim().slice(0, 120);
  if (!clean) throw "el nombre no es válido";
  return clean;
};
const dataUrl = (file) => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => fail(r.error); r.readAsDataURL(file); });

let db;
const openDb = () => new Promise((ok, fail) => {
  const r = indexedDB.open("nebula-mark", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("docs", { keyPath: "key" });
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});
async function tx(mode, run) {
  db ??= await openDb();
  return new Promise((ok, fail) => {
    const t = db.transaction("docs", mode), req = run(t.objectStore("docs"));
    t.oncomplete = () => ok(req?.result);
    t.onerror = t.onabort = () => fail(t.error);
  });
}
const all = () => tx("readonly", (s) => s.getAll());
const put = (...records) => tx("readwrite", (s) => { for (const r of records) s.put(r); });

// ── En el navegador ──────────────────────────────────────────
// Un documento es { key, name, dir, text, modified }; una carpeta, { key: "dir:a/b", kind: "dir" }.
const dirOf = (key) => key ? key.slice(4) : "";
const box = {
  async list() {
    const entries = [], dirs = new Set();
    const addDirs = (path) => { for (; path; path = path.replace(/\/?[^/]*$/, "")) dirs.add(path); };
    for (const r of await all()) {
      if (r.kind === "dir") addDirs(dirOf(r.key));
      else if (!r.kind) { addDirs(r.dir ?? ""); entries.push({ key: r.key, name: r.name, ext: "md", dir: r.dir ?? "", kind: "doc", modified: r.modified }); }
    }
    for (const path of dirs) entries.push({ key: `dir:${path}`, name: path.split("/").at(-1), ext: "", dir: path.replace(/\/?[^/]*$/, ""), kind: "dir", modified: 0 });
    return { name: "Mis documentos", root: "", home: true, entries, partial: false };
  },
  async read(key) {
    const d = await tx("readonly", (s) => s.get(key));
    if (!d) throw "el documento ya no existe";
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
  async free(dir, name, kind) {
    const taken = new Set((await box.list()).entries.filter((e) => e.dir === dir && (e.kind === "dir") === (kind === "dir")).map((e) => e.name));
    let free = name;
    for (let n = 2; taken.has(free); n++) free = `${name} ${n}`;
    return free;
  },
  async create(parent, name, text) {
    const key = id(), dir = dirOf(parent);
    await put({ key, name: await box.free(dir, name), dir, text, modified: Date.now() });
    return key;
  },
  async createFolder(parent, name) {
    const dir = dirOf(parent), key = `dir:${join(dir, await box.free(dir, safe(name), "dir"))}`;
    await put({ key, kind: "dir" });
    return key;
  },
  async place(key, dir, name) {
    if (!key.startsWith("dir:")) { await put({ ...await box.read(key), dir, name }); return key; }
    const old = dirOf(key), next = join(dir, name);
    if (next === old) return key;
    if (`${next}/`.startsWith(`${old}/`)) throw "una carpeta no puede ir dentro de sí misma";
    if ((await box.list()).entries.some((e) => e.key === `dir:${next}`)) throw "ya hay una carpeta con ese nombre";
    const moved = (path) => path === old || path.startsWith(`${old}/`) ? next + path.slice(old.length) : null;
    const records = await all();
    await tx("readwrite", (s) => {
      s.put({ key: `dir:${next}`, kind: "dir" });
      for (const r of records) {
        const to = moved(r.kind === "dir" ? dirOf(r.key) : r.kind ? "" : r.dir ?? "");
        if (to === null) continue;
        if (r.kind === "dir") { s.delete(r.key); s.put({ key: `dir:${to}`, kind: "dir" }); }
        else s.put({ ...r, dir: to });
      }
    });
    return `dir:${next}`;
  },
  async rename(key, name) {
    const dir = key.startsWith("dir:") ? dirOf(key).replace(/\/?[^/]*$/, "") : (await box.read(key)).dir ?? "";
    return box.place(key, dir, key.startsWith("dir:") ? safe(name) : name);
  },
  move: async (key, parent) => box.place(key, dirOf(parent), key.startsWith("dir:") ? key.split(/[/:]/).at(-1) : (await box.read(key)).name),
  async remove(key) {
    const old = key.startsWith("dir:") ? dirOf(key) : null, records = old === null ? [] : await all();
    await tx("readwrite", (s) => {
      s.delete(key);
      for (const r of records) if (r.kind !== "root" && `${r.kind === "dir" ? dirOf(r.key) : r.dir ?? ""}/`.startsWith(`${old}/`)) s.delete(r.key);
    });
  },
  async search(query) {
    const q = fold(query.trim());
    return !q ? [] : (await all()).filter((r) => !r.kind).map((r) => ({ key: r.key, ...searchText(r.text, q) })).filter((r) => r.total).slice(0, 200);
  },
  // La imagen viaja dentro del propio documento, reducida.
  async addImage(_, file) {
    if (file.type === "image/svg+xml" || file.type === "image/gif") return { data: await dataUrl(file) };
    const bmp = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL("image/webp", 0.85) };
  },
  imageSrc: (src) => src,
  fileSrc: () => "",
};

// ── Una carpeta del disco ────────────────────────────────────
// Las claves son "root:<id>/ruta/archivo.md".
function disk(root, handle) {
  const pathOf = (key) => key.slice(root.length + 1), keyOf = (path) => `${root}/${path}`;
  const split = (path) => [path.replace(/\/?[^/]*$/, ""), path.split("/").at(-1)];
  const folder = async (path) => { let dir = handle; for (const part of path.split("/").filter(Boolean)) dir = await dir.getDirectoryHandle(part); return dir; };
  const file = async (path) => { const [dir, name] = split(path); return (await folder(dir)).getFileHandle(name); };
  const exists = async (dir, name) => { for await (const other of dir.keys()) if (other.toLowerCase() === name.toLowerCase()) return true; return false; };
  const write = async (target, data) => { const w = await target.createWritable(); await w.write(data); await w.close(); };
  // El navegador no renombra: se copia, se comprueba y se borra el original.
  async function relocate(key, dir, name) {
    const [from, old] = split(pathOf(key)), source = await folder(from), target = await folder(dir);
    if (from === dir && name === old) return key;
    let handle;
    try { handle = await source.getFileHandle(old); } catch { throw "el navegador no puede mover ni renombrar carpetas del disco; en la app sí se puede"; }
    if (await exists(target, name)) throw "ya hay algo con ese nombre";
    const original = await handle.getFile(), copy = await target.getFileHandle(name, { create: true });
    await write(copy, original);
    if ((await copy.getFile()).size !== original.size) throw "no se pudo copiar el archivo";
    await source.removeEntry(old);
    return keyOf(join(dir, name));
  }
  const place = {
    async list() {
      const entries = [], pending = [[handle, ""]], start = performance.now();
      for (const [dir, path] of pending) {
        try {
          for await (const [name, h] of dir.entries()) {
            if (entries.length >= 20000 || performance.now() - start > 8000) return { name: handle.name, root, home: false, entries, partial: true };
            if (name.startsWith(".") || name === "node_modules" || name === "target") continue;
            const kind = h.kind === "directory" ? "dir" : isDoc.test(name) ? "doc" : isImage.test(name) ? "image" : null;
            if (!kind) continue;
            entries.push({ key: keyOf(join(path, name)), name: kind === "doc" ? stem(name) : name, ext: kind === "dir" ? "" : extension(name), dir: path, kind, modified: 0 });
            if (kind === "dir") pending.push([h, join(path, name)]);
          }
        } catch (e) { if (!path) throw e; }
      }
      return { name: handle.name, root, home: false, entries, partial: false };
    },
    async read(key) {
      const f = await (await file(pathOf(key))).getFile();
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await f.arrayBuffer()); } catch { throw "no es un archivo de texto UTF-8"; }
      return { name: stem(f.name), text, modified: f.lastModified };
    },
    async write(key, text, expected) {
      let h;
      try { h = await file(pathOf(key)); } catch (e) { throw e.name === "NotFoundError" ? "missing" : e; }
      if (expected != null && (await h.getFile()).lastModified !== expected) throw "conflict";
      await write(h, text);
      return (await h.getFile()).lastModified;
    },
    async create(parent, name, text) {
      const path = parent && parent !== root ? pathOf(parent) : "", dir = await folder(path);
      name = safe(name);
      let free = `${name}.md`;
      for (let n = 2; await exists(dir, free); n++) free = `${name} ${n}.md`;
      await write(await dir.getFileHandle(free, { create: true }), text);
      return keyOf(join(path, free));
    },
    async createFolder(parent, name) {
      const path = parent && parent !== root ? pathOf(parent) : "", dir = await folder(path);
      name = safe(name);
      let free = name;
      for (let n = 2; await exists(dir, free); n++) free = `${name} ${n}`;
      await dir.getDirectoryHandle(free, { create: true });
      return keyOf(join(path, free));
    },
    rename: (key, name) => { const [dir, old] = split(pathOf(key)); return relocate(key, dir, `${safe(name)}.${extension(old)}`); },
    move: (key, parent) => relocate(key, parent && parent !== root ? pathOf(parent) : "", split(pathOf(key))[1]),
    async remove(key) { const [dir, name] = split(pathOf(key)); await (await folder(dir)).removeEntry(name, { recursive: true }); },
    async search(query) {
      const q = fold(query.trim()), out = [];
      if (!q) return out;
      for (const e of (await place.list()).entries) {
        if (e.kind !== "doc") continue;
        const found = await place.read(e.key).then((d) => searchText(d.text, q), () => null);
        if (found && out.push({ key: e.key, ...found }) === 200) break;
      }
      return out;
    },
    async addImage(key, image) {
      const dir = await (await folder(split(pathOf(key))[0])).getDirectoryHandle("imagenes", { create: true });
      const name = safe(image.name || "imagen.png"), ext = extension(name) || "png";
      if (!isImage.test(`.${ext}`)) throw "el formato de imagen no es compatible";
      let free = `${stem(name)}.${ext}`;
      for (let n = 2; await exists(dir, free); n++) free = `${stem(name)}-${n}.${ext}`;
      await write(await dir.getFileHandle(free, { create: true }), image);
      return { src: `imagenes/${free}` };
    },
    imageSrc(src, key) {
      const base = new URL(`http://x/${split(pathOf(key))[0].split("/").map(encodeURIComponent).join("/")}/`);
      return place.fileSrc(keyOf(decodeURIComponent(new URL(src, base).pathname).replace(/^\/+/, "")));
    },
    fileSrc: async (key) => URL.createObjectURL(await (await file(pathOf(key))).getFile()),
  };
  return place;
}

// ── El sitio abierto ─────────────────────────────────────────
let place = box;
const roots = async () => (await all()).filter((r) => r.kind === "root").sort((a, b) => b.used - a.used);
async function adopt(handle) {
  for (const r of await roots()) if (await r.handle.isSameEntry(handle)) return r.key;
  const key = `root:${id()}`;
  await put({ key, kind: "root", handle, name: handle.name, used: Date.now() });
  return key;
}
const pick = (props) => new Promise((ok) => {
  const input = Object.assign(document.createElement("input"), { type: "file", multiple: true, ...props });
  input.onchange = () => ok([...input.files]);
  input.oncancel = () => ok([]);
  input.click();
});
// Sin acceso al disco (Firefox, Safari), la carpeta se copia al navegador.
async function importFolder() {
  const files = (await pick({ webkitdirectory: true })).filter((f) => isDoc.test(f.name) && !/(^|\/)(\.|node_modules\/)/.test(f.webkitRelativePath));
  if (!files.length) return null;
  const top = files[0].webkitRelativePath.split("/")[0], name = await box.free("", safe(top), "dir");
  const records = [];
  for (const f of files) {
    const dir = f.webkitRelativePath.split("/").slice(1, -1).join("/");
    records.push({ key: id(), name: stem(f.name), dir: join(name, dir).replace(/\/$/, ""), text: await f.text(), modified: f.lastModified });
  }
  await put({ key: `dir:${name}`, kind: "dir" }, ...records);
  return "";
}
const forward = (name) => (...args) => place[name](...args);

export const webStore = {
  ...Object.fromEntries(["list", "read", "write", "create", "createFolder", "rename", "move", "remove", "search", "addImage", "imageSrc", "fileSrc"].map((n) => [n, forward(n)])),
  // Devuelve la carpeta elegida, "" si se ha copiado al navegador o null.
  async pickFolder() {
    if (!window.showDirectoryPicker) return importFolder();
    try { return await adopt(await showDirectoryPicker({ mode: "readwrite" })); }
    catch (e) { if (e.name === "AbortError") return null; throw e; }
  },
  adopt,
  folders: async () => (await roots()).map((r) => ({ name: r.name, path: r.key })),
  // Requiere un clic: el navegador puede volver a pedir permiso.
  async openFolder(key) {
    if (!key) { place = box; localStorage.removeItem("nebulaMarkFolder"); return; }
    const r = (await roots()).find((r) => r.key === key);
    if (!r) throw "la carpeta ya no está disponible";
    if (await r.handle.requestPermission?.({ mode: "readwrite" }) === "denied") throw "el navegador no ha dado permiso";
    await put({ ...r, used: Date.now() });
    place = disk(key, r.handle);
    localStorage.nebulaMarkFolder = key;
  },
  // Al recargar: vuelve a la última carpeta, o la devuelve si hace falta un clic.
  async resume() {
    const r = localStorage.nebulaMarkFolder && (await roots()).find((r) => r.key === localStorage.nebulaMarkFolder);
    if (!r) return null;
    if (await r.handle.queryPermission?.({ mode: "readwrite" }) === "prompt") return { name: r.name, path: r.key };
    place = disk(r.key, r.handle);
    return null;
  },
  async open() { const keys = []; for (const f of await pick({ accept: ".md,.markdown,.txt,text/markdown,text/plain" })) keys.push(await webStore.importFile(f)); return keys; },
  importFile: async (file) => place.create(null, stem(file.name), await file.text()),
  async exportFile(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return true;
  },
  initial: async () => null,
  onOpen() {},
  onFolder() {},
  onImage() {},
  openLink: (url) => window.open(url, "_blank", "noopener"),
  window: null,
};
