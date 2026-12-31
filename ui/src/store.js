// Dónde viven los documentos. Misma interfaz en todas partes:
//  · apps (escritorio y móvil): archivos .md reales, a través de Rust
//  · web: el navegador o una carpeta del disco (store-web.js)
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { webStore } from "./store-web.js";

export const native = "__TAURI_INTERNALS__" in window;
export const mobile = native && /Android|iPhone|iPad/i.test(navigator.userAgent) || native && navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform);

const nativeStore = {
  list: () => invoke("list_docs"),
  read: (key) => invoke("read_doc", { path: key }),
  write: (key, text, expected) => invoke("write_doc", { path: key, text, expected }),
  // `dir` es la clave de una carpeta, o null para la carpeta abierta.
  create: (dir, name, text) => invoke("create_doc", { dir, name, text }),
  createFolder: (dir, name) => invoke("create_folder", { dir, name }),
  move: (key, dir) => invoke("move_entry", { path: key, dir }),
  search: (query) => invoke("search_docs", { query }),
  rename: (key, name) => invoke("rename_doc", { path: key, name }),
  remove: (key) => invoke("delete_doc", { path: key }),
  open: () => invoke("open_file"),
  // El móvil no deja abrir carpetas de otras apps.
  pickFolder: mobile ? null : () => invoke("pick_folder"),
  openFolder: (path) => invoke("open_folder", { path }),
  folders: async () => mobile ? [] : invoke("recent_folders"),
  reveal: mobile ? null : (key) => invoke("reveal", { path: key }),
  onFolder: (fn) => listen("open-folder", (e) => fn(e.payload)),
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
    if (absolute) return convertFileSrc(path);
    // Tauri no acepta rutas con «..»: se resuelven antes.
    const out = key.split(/[\\/]/).slice(0, -1);
    for (const part of path.split(/[\\/]/)) if (part === "..") out.pop(); else if (part && part !== ".") out.push(part);
    return convertFileSrc(out.join(key.includes("\\") ? "\\" : "/"));
  },
  fileSrc: (key) => convertFileSrc(key),
  show: (dark) => mobile ? null : invoke("show_window", { dark }),
  // Actualización automática: solo en el escritorio.
  updates: mobile ? null : { download: () => invoke("update_download"), restart: () => invoke("update_restart"), discard: () => invoke("update_discard"), finish: () => invoke("finish") },
  get window() { return mobile ? null : getCurrentWindow(); },
};

export const store = native ? nativeStore : webStore;
