import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { store } from "./store.js";

const clean = { FORBID_TAGS: ["style", "form"], ADD_ATTR: ["target"] };
const external = /^(https?|mailto|tel):/i;

export function createPreview(pane, page, { onTask, onLink, findImage }) {
  let blocks = []; // { line, html, el }
  let key = null;

  // En la web la dirección de la imagen llega más tarde.
  const setSource = (img, get) => Promise.resolve().then(get).then((src) => { img.src = src; }, () => {});

  function build(html) {
    const el = document.createElement("div");
    el.className = "block";
    el.innerHTML = DOMPurify.sanitize(html, clean);
    for (const img of el.querySelectorAll("img")) {
      const src = img.getAttribute("src") ?? "";
      if (src && !/^([a-z][a-z\d+.-]+:|\/\/)/i.test(src)) { const doc = key; img.removeAttribute("src"); setSource(img, () => store.imageSrc(src, doc)); }
      img.loading = "lazy";
    }
    // ![[foto.png]] muestra la imagen; con otro documento queda como enlace.
    for (const span of el.querySelectorAll("[data-wiki-embed]")) {
      const target = span.dataset.wikiEmbed, found = findImage(target);
      if (found) {
        const img = Object.assign(document.createElement("img"), { alt: found.name, loading: "lazy" });
        setSource(img, () => store.fileSrc(found.key));
        span.replaceWith(img);
      } else {
        const a = Object.assign(document.createElement("a"), { href: "#", textContent: span.textContent });
        a.dataset.wiki = target;
        span.replaceWith(a);
      }
    }
    for (const code of el.querySelectorAll("pre > code[class*='language-']")) {
      const lang = /language-(\S+)/.exec(code.className)[1];
      if (hljs.getLanguage(lang)) code.innerHTML = hljs.highlight(code.textContent, { language: lang }).value;
    }
    if (el.firstElementChild?.tagName === "PRE" && el.childElementCount === 1) {
      const b = Object.assign(document.createElement("button"), { className: "copy", textContent: "Copiar" });
      el.append(b);
    }
    return el;
  }

  // Solo se reconstruyen los bloques entre el prefijo y el sufijo comunes.
  function update(next, docKey) {
    if (docKey !== key) { key = docKey; blocks = []; page.replaceChildren(); pane.scrollTop = 0; }
    let a = 0, endOld = blocks.length, endNew = next.length;
    while (a < endOld && a < endNew && blocks[a].html === next[a].html) a++;
    while (endOld > a && endNew > a && blocks[endOld - 1].html === next[endNew - 1].html) { endOld--; endNew--; }
    const tail = blocks.slice(endOld), anchor = tail[0]?.el ?? null;
    for (const b of blocks.slice(a, endOld)) b.el.remove();
    const fresh = next.slice(a, endNew).map((b) => ({ ...b, el: build(b.html) }));
    for (const b of fresh) page.insertBefore(b.el, anchor);
    blocks = [...blocks.slice(0, a), ...fresh, ...tail];
    blocks.forEach((b, i) => { b.line = next[i].line; });
    page.classList.toggle("huge", blocks.length > 1200);
  }

  page.addEventListener("click", async (e) => {
    const copy = e.target.closest(".copy");
    if (copy) {
      await navigator.clipboard.writeText(copy.parentElement.querySelector("code").textContent);
      copy.textContent = "Copiado";
      setTimeout(() => { copy.textContent = "Copiar"; }, 1400);
      return;
    }
    if (e.target.matches("input[data-task]")) {
      e.preventDefault(); // manda el texto: la casilla se redibuja al cambiar
      const block = blocks.find((b) => b.el.contains(e.target));
      onTask(block.line + Number(e.target.dataset.task));
      return;
    }
    const a = e.target.closest("a[href]");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href"), tab = e.ctrlKey || e.metaKey;
    if (a.dataset.wiki !== undefined) return onLink(a.dataset.wiki, { wiki: true, tab });
    if (href.startsWith("#")) goTo(decodeURIComponent(href.slice(1)));
    else if (external.test(href)) store.openLink(href);
    else if (!/^([a-z][a-z\d+.-]+:|\/\/)/i.test(href)) {
      let path = href;
      try { path = decodeURIComponent(href); } catch {}
      onLink(path, { tab });
    }
  });

  function goTo(id) {
    const el = page.querySelector(`[id="${CSS.escape(id)}"]`);
    if (el) pane.scrollTo({ top: el.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 24 });
  }

  const points = (lines) => {
    const base = pane.getBoundingClientRect().top - pane.scrollTop;
    const p = [{ line: 0, y: 0 }];
    for (const b of blocks) if (b.line > p.at(-1).line) p.push({ line: b.line, y: b.el.getBoundingClientRect().top - base - 24 });
    if (lines > p.at(-1).line) p.push({ line: lines, y: page.getBoundingClientRect().bottom - base });
    return p;
  };
  const interpolate = (p, from, to, v) => {
    let i = p.findIndex((q) => q[from] > v);
    if (i < 0) return p.at(-1)[to];
    if (i === 0) return p[0][to];
    const a = p[i - 1], b = p[i];
    return a[to] + (b[to] - a[to]) * (v - a[from]) / (b[from] - a[from]);
  };
  return {
    update, goTo,
    scrollToLine: (line, lines) => { pane.scrollTop = interpolate(points(lines), "line", "y", line); },
    topLine: (lines) => interpolate(points(lines), "y", "line", pane.scrollTop),
    html: () => {
      const copy = page.cloneNode(true);
      for (const el of copy.querySelectorAll(".copy")) el.remove();
      for (const el of copy.querySelectorAll("input[data-task]")) el.disabled = true;
      return copy.innerHTML;
    },
  };
}
