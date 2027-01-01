// Árbol de la carpeta abierta: teclado, arrastrar, renombrar en el sitio y menú.
import { icon } from "./icons.js";

const compare = new Intl.Collator("es", { numeric: true, sensitivity: "base" }).compare;
const element = (tag, props, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
// Ruta relativa: "guías/uso" para una carpeta, "guías/uso.md" para un archivo.
export const pathOf = (e) => (e.dir ? `${e.dir}/` : "") + (e.kind === "doc" ? `${e.name}.${e.ext}` : e.name);

export function createTree(list, { expanded, onOpen, onToggle, onMenu, onMove, onRename, onRemove }) {
  let entries = [], byDir = new Map(), rows = [], current = null, focused = null, editing = null;

  function draw(next) {
    if (next) {
      entries = next.entries; current = next.current;
      byDir = new Map();
      for (const e of entries) byDir.has(e.dir) ? byDir.get(e.dir).push(e) : byDir.set(e.dir, [e]);
      const order = next.sort === "modified" ? (a, b) => b.modified - a.modified || compare(a.name, b.name) : (a, b) => compare(a.name, b.name);
      for (const group of byDir.values()) group.sort((a, b) => (b.kind === "dir") - (a.kind === "dir") || (a.kind === "dir" ? compare(a.name, b.name) : order(a, b)));
    }
    if (editing) return; // se redibuja al terminar de escribir el nombre
    const hadFocus = list.contains(document.activeElement), scroll = list.scrollTop;
    rows = [];
    const walk = (dir, depth) => { for (const e of byDir.get(dir) ?? []) { rows.push({ e, depth }); if (e.kind === "dir" && expanded().has(pathOf(e))) walk(pathOf(e), depth + 1); } };
    walk("", 0);
    if (!rows.some((r) => r.e.key === focused)) focused = rows.some((r) => r.e.key === current) ? current : rows[0]?.e.key ?? null;
    list.replaceChildren(...rows.map(row));
    list.scrollTop = scroll;
    if (hadFocus) buttonOf(focused)?.focus({ preventScroll: true });
  }
  function row({ e, depth }) {
    const dir = e.kind === "dir", open = dir && expanded().has(pathOf(e));
    const b = element("button", { className: "row", title: dir ? e.name : pathOf(e), tabIndex: e.key === focused ? 0 : -1 }, element("span", { className: "name" }, e.name));
    b.style.setProperty("--depth", depth);
    b.setAttribute("role", "treeitem");
    b.setAttribute("aria-level", depth + 1);
    if (dir) { b.setAttribute("aria-expanded", open); b.prepend(icon("ChevronRight")); }
    else b.setAttribute("aria-current", e.key === current);
    if (e.kind === "doc" && e.ext !== "md") b.append(element("small", {}, e.ext));
    const more = element("button", { className: "icon", ariaLabel: `Opciones de ${e.name}`, title: "Opciones", tabIndex: -1, onclick: () => { const r = more.getBoundingClientRect(); onMenu(e, r.left, r.bottom + 2); } }, icon("Ellipsis"));
    const li = element("li", {}, b, more);
    li.setAttribute("role", "none");
    li.dataset.key = e.key;
    return li;
  }
  const itemOf = (key) => [...list.children].find((li) => li.dataset.key === key);
  const buttonOf = (key) => itemOf(key)?.firstElementChild;
  const at = (target) => rows.find((r) => r.e.key === target.closest?.("li[data-key]")?.dataset.key);
  function focus(key) {
    const old = buttonOf(focused), next = buttonOf(key);
    if (old) old.tabIndex = -1;
    if (!next) return;
    focused = key; next.tabIndex = 0; next.focus();
  }

  let dragged = false; // el clic que sigue a un arrastre no abre nada
  list.addEventListener("click", (ev) => {
    const r = ev.target.closest(".row") && at(ev.target);
    if (!r || dragged || editing) return;
    focused = r.e.key;
    r.e.kind === "dir" ? onToggle(r.e) : onOpen(r.e, ev.ctrlKey || ev.metaKey);
  });
  list.addEventListener("auxclick", (ev) => { const r = at(ev.target); if (ev.button === 1 && r && r.e.kind !== "dir") { ev.preventDefault(); onOpen(r.e, true); } });
  list.addEventListener("contextmenu", (ev) => { if (editing) return; ev.preventDefault(); onMenu(at(ev.target)?.e ?? null, ev.clientX, ev.clientY); });
  list.addEventListener("keydown", (ev) => {
    if (editing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const i = rows.findIndex((r) => r.e.key === focused), r = rows[i];
    if (!r) return;
    const dir = r.e.kind === "dir", open = dir && expanded().has(pathOf(r.e));
    const act = {
      ArrowDown: () => focus(rows[i + 1]?.e.key), ArrowUp: () => focus(rows[i - 1]?.e.key),
      Home: () => focus(rows[0].e.key), End: () => focus(rows.at(-1).e.key),
      ArrowRight: () => dir && (open ? rows[i + 1]?.depth > r.depth && focus(rows[i + 1].e.key) : onToggle(r.e)),
      ArrowLeft: () => open ? onToggle(r.e) : focus(rows.slice(0, i).findLast((q) => q.depth < r.depth)?.e.key),
      F2: () => rename(r.e.key), Delete: () => onRemove(r.e),
      ContextMenu: () => { const b = buttonOf(focused).getBoundingClientRect(); onMenu(r.e, b.left + 20, b.bottom); },
    }[ev.key];
    if (act) { ev.preventDefault(); act(); }
  });

  // Arrastrar con el ratón. No se usa el arrastre del navegador porque la app
  // ya lo reserva para recibir archivos de fuera.
  list.addEventListener("pointerdown", (ev) => {
    const r = ev.target.closest(".row") && at(ev.target);
    dragged = false;
    if (!r || ev.button || ev.pointerType !== "mouse" || editing) return;
    let ghost, over, timer;
    const mark = (li) => { if (over === li) return; over?.classList.remove("drop"); over = li; over?.classList.add("drop"); };
    const move = (m) => {
      if (!ghost) {
        if (Math.hypot(m.clientX - ev.clientX, m.clientY - ev.clientY) < 6) return;
        dragged = true;
        ghost = element("div", { className: "ghost" }, r.e.name);
        document.body.append(ghost);
      }
      ghost.style.translate = `${m.clientX + 12}px ${m.clientY + 8}px`;
      const el = document.elementFromPoint(m.clientX, m.clientY), t = el && list.contains(el) ? at(el) : null;
      const dir = !t ? null : t.e.kind === "dir" ? t.e : rows.find((q) => q.e.kind === "dir" && pathOf(q.e) === t.e.dir)?.e;
      mark(dir ? itemOf(dir.key) : el && list.parentElement.contains(el) ? list : null);
      clearTimeout(timer);
      if (t?.e.kind === "dir" && !expanded().has(pathOf(t.e))) timer = setTimeout(() => { const key = t.e.key; onToggle(t.e); over = null; mark(itemOf(key)); }, 700);
    };
    const end = (m) => {
      clearTimeout(timer);
      removeEventListener("pointermove", move); removeEventListener("pointerup", end); removeEventListener("pointercancel", end); removeEventListener("keydown", stop, true);
      const target = over; mark(null); ghost?.remove();
      if (!ghost || m.type !== "pointerup" || !target) return;
      const to = target === list ? "" : pathOf(rows.find((q) => q.e.key === target.dataset.key).e);
      if (to !== r.e.dir && !(r.e.kind === "dir" && `${to}/`.startsWith(`${pathOf(r.e)}/`))) onMove(r.e, to);
    };
    const stop = (k) => { if (k.key === "Escape") { k.preventDefault(); k.stopPropagation(); end(k); } };
    addEventListener("pointermove", move); addEventListener("pointerup", end); addEventListener("pointercancel", end); addEventListener("keydown", stop, true);
  });

  function rename(key) {
    const li = itemOf(key), r = rows.find((q) => q.e.key === key);
    if (!r || r.e.kind === "image" && !r.e.name) return;
    const name = r.e.kind === "image" ? r.e.name.replace(/\.[^.]*$/, "") : r.e.name;
    const box = element("input", { className: "rename", value: name, spellcheck: false, ariaLabel: "Nombre nuevo" });
    box.style.setProperty("--depth", r.depth);
    editing = key;
    li.replaceChildren(box);
    box.focus(); box.select();
    const done = async (keep) => {
      if (!editing) return;
      editing = null;
      const next = box.value.trim();
      if (keep && next && next !== name) await onRename(r.e, next);
      draw();
      if (list.contains(document.activeElement) || document.activeElement === document.body) focus(focused);
    };
    box.onblur = () => done(true);
    box.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); done(true); } if (e.key === "Escape") { e.preventDefault(); done(false); } };
  }
  return { draw, rename, reveal: (key) => itemOf(key)?.scrollIntoView({ block: "nearest" }), focus: () => buttonOf(focused)?.focus() };
}

// Menú flotante. `items`: { name, icon, run, danger } o "|".
export function openMenu(items, x, y) {
  document.querySelector(".menu")?.remove();
  const back = document.activeElement;
  const box = element("div", { className: "menu" });
  box.setAttribute("role", "menu");
  const close = () => { box.remove(); removeEventListener("pointerdown", outside, true); removeEventListener("blur", close); removeEventListener("resize", close); };
  const outside = (e) => { if (!box.contains(e.target)) close(); };
  for (const it of items) {
    if (it === "|") { box.append(document.createElement("hr")); continue; }
    if (it.title) { box.append(element("p", {}, it.title)); continue; }
    const b = element("button", { className: it.danger ? "danger" : "", title: it.hint ?? "", onclick: () => { close(); back?.focus?.({ preventScroll: true }); it.run(); } }, icon(it.icon), element("span", {}, it.name));
    b.setAttribute("role", "menuitem");
    box.append(b);
  }
  box.onkeydown = (e) => {
    const all = [...box.querySelectorAll("button")], i = all.indexOf(document.activeElement), step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) { e.preventDefault(); all[(i + step + all.length) % all.length].focus(); }
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); close(); back?.focus?.({ preventScroll: true }); }
    e.stopPropagation();
  };
  document.body.append(box);
  box.style.left = `${Math.max(8, Math.min(x, innerWidth - box.offsetWidth - 8))}px`;
  box.style.top = `${Math.max(8, Math.min(y, innerHeight - box.offsetHeight - 8))}px`;
  box.querySelector("button")?.focus({ preventScroll: true });
  addEventListener("pointerdown", outside, true); addEventListener("blur", close); addEventListener("resize", close);
}
