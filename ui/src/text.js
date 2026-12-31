// Texto: comparar sin acentos, buscar y ajustar enlaces al mover archivos.
export const fold = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// Primera coincidencia de `query` (ya normalizada) en el texto original: [desde, hasta].
export function findFolded(text, query) {
  let folded = "";
  const from = [];
  let at = 0;
  for (const c of text) {
    for (const f of fold(c)) for (let i = 0; i < f.length; i++) from.push(at);
    folded += fold(c);
    at += c.length;
  }
  const i = query ? folded.indexOf(query) : -1;
  return i < 0 ? null : [from[i], from[i + query.length] ?? text.length];
}

// Igual que `search` en desktop/src/files.rs, para la web.
export function searchText(text, query) {
  const hits = [];
  let total = 0;
  if (!fold(text).includes(query)) return null;
  text.split(/\r\n?|\n/).forEach((line, n) => {
    if (!fold(line).includes(query)) return;
    total++;
    if (hits.length === 4) return;
    const start = line.length > 90 ? Math.max(0, findFolded(line, query)[0] - 24) : 0;
    hits.push({ line: n, text: ((start ? "…" : "") + line.slice(start, start + 160)).trim() });
  });
  return total ? { hits, total } : null;
}

// "a/b" + "../c.md" → "a/c.md". null si se sale de la carpeta.
export function resolvePath(dir, path) {
  const out = path.startsWith("/") ? [] : dir.split("/").filter(Boolean);
  for (const part of path.split("/")) {
    if (part === "..") { if (!out.length) return null; out.pop(); }
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}
const relative = (dir, path) => {
  const from = dir.split("/").filter(Boolean), to = path.split("/");
  while (from.length && to.length > 1 && from[0] === to[0]) { from.shift(); to.shift(); }
  return "../".repeat(from.length) + to.join("/");
};

// Al mover un documento, sus imágenes y enlaces relativos siguen apuntando a lo mismo.
export function relink(text, from, to) {
  const fix = (url) => {
    const [, open, path, rest] = /^(<?)([^#?>]*)(.*)$/s.exec(url);
    if (!path || /^([a-z][a-z\d+.-]*:|[\/\\])/i.test(path)) return url;
    const target = resolvePath(from, path);
    return target ? open + relative(to, target) + rest : url;
  };
  let fence = null;
  return text.split("\n").map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (mark?.startsWith(fence)) fence = null; return line; }
    if (mark) { fence = mark; return line; }
    return line
      .split(/(`+[^`]*`+)/).map((part, i) => i % 2 ? part : part.replace(/(\]\()(<[^>]*>|(?:[^()\s]|\([^()\s]*\))+)/g, (_, a, url) => a + fix(url))).join("")
      .replace(/^( {0,3}\[[^\]^][^\]]*\]:\s*)(<[^>]*>|\S+)/, (_, a, url) => a + fix(url));
  }).join("\n");
}
