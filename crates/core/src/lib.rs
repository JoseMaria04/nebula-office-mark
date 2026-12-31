//! Motor Markdown de Mark.
//!
//! Convierte Markdown en una lista de bloques HTML independientes. Trabajar por
//! bloques permite que la vista previa solo toque lo que ha cambiado y que el
//! scroll del editor se sincronice con la línea de origen de cada bloque.
//!
//! El HTML devuelto NO está saneado: la interfaz lo pasa por DOMPurify.

mod wasm;

use pulldown_cmark::{
    html, CodeBlockKind, CowStr, Event, LinkType, Options, Parser, Tag, TagEnd,
    TextMergeWithOffset,
};
use serde::Serialize;
use std::collections::HashMap;

#[derive(Serialize, Debug, PartialEq)]
pub struct Block {
    /// Línea de origen (empieza en 0).
    pub line: usize,
    pub html: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Heading {
    pub level: u8,
    pub text: String,
    pub id: String,
    pub line: usize,
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Stats {
    pub words: usize,
    pub chars: usize,
    pub minutes: usize,
}

#[derive(Serialize, Debug, Default)]
pub struct Document {
    pub blocks: Vec<Block>,
    pub outline: Vec<Heading>,
    pub stats: Stats,
}

fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
        | Options::ENABLE_MATH
        | Options::ENABLE_GFM
        | Options::ENABLE_WIKILINKS
}

pub fn render(src: &str) -> Document {
    let newlines: Vec<usize> = src.match_indices('\n').map(|(i, _)| i).collect();
    let line_of = |offset: usize| newlines.partition_point(|&n| n < offset);

    let mut doc = Document::default();
    let mut slugs: HashMap<String, usize> = HashMap::new();
    let mut notes = Footnotes::default();

    let mut buf: Vec<Event> = Vec::new();
    let mut block_line = 0;
    let mut depth = 0usize;
    // Etiquetas HTML sin cerrar: mantienen unido, por ejemplo, un <details>
    // cuyo contenido son varios bloques Markdown.
    let mut open_html = 0i32;
    let mut heading: Option<(usize, String)> = None;
    let (mut in_link, mut in_code, mut in_meta) = (0usize, false, false);
    let mut wiki_images: Vec<bool> = Vec::new();

    for (event, range) in TextMergeWithOffset::new(Parser::new_ext(src, options()).into_offset_iter())
    {
        if buf.is_empty() && depth == 0 {
            block_line = line_of(range.start);
        }

        match &event {
            Event::Text(t) if !in_meta => {
                doc.stats.words += count_words(t);
                if let Some((_, text)) = &mut heading {
                    text.push_str(t);
                }
            }
            Event::Code(t) => {
                doc.stats.words += count_words(t);
                if let Some((_, text)) = &mut heading {
                    text.push_str(t);
                }
            }
            _ => {}
        }

        match event {
            Event::Start(tag) => {
                depth += 1;
                match &tag {
                    Tag::Heading { .. } => heading = Some((buf.len(), String::new())),
                    Tag::Link { .. } | Tag::Image { .. } => in_link += 1,
                    Tag::CodeBlock(_) => in_code = true,
                    Tag::MetadataBlock(_) => in_meta = true,
                    _ => {}
                }
                if let Tag::Image { link_type, .. } = &tag {
                    wiki_images.push(matches!(link_type, LinkType::WikiLink { .. }));
                }
                match tag {
                    // [[Nota]] y ![[foto.png]]: la interfaz sabe qué archivo es cada uno.
                    Tag::Link { link_type: LinkType::WikiLink { .. }, dest_url, .. } => {
                        buf.push(raw(format!("<a href=\"#\" data-wiki=\"{}\">", attribute(&dest_url))));
                    }
                    Tag::Image { link_type: LinkType::WikiLink { .. }, dest_url, .. } => {
                        buf.push(raw(format!("<span data-wiki-embed=\"{}\">", attribute(&dest_url))));
                    }
                    // La numeración la llevamos nosotros porque cada bloque se
                    // escribe por separado.
                    Tag::FootnoteDefinition(name) => {
                        let n = notes.number(&name);
                        buf.push(raw(format!("<li id=\"fn-{n}\" value=\"{n}\">")));
                    }
                    Tag::CodeBlock(CodeBlockKind::Fenced(info)) => {
                        // Solo el lenguaje: "rust,ignore" o "js title=x" → rust, js
                        let lang = info
                            .split(|c: char| c == ',' || c.is_whitespace())
                            .next()
                            .unwrap_or("")
                            .to_string();
                        buf.push(Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(lang.into()))));
                    }
                    other => buf.push(Event::Start(other)),
                }
            }
            Event::End(end) => {
                depth -= 1;
                match end {
                    TagEnd::Heading(level) => {
                        if let Some((at, text)) = heading.take() {
                            let id = unique_slug(&text, &mut slugs);
                            if let Some(Event::Start(Tag::Heading { id: slot, .. })) = buf.get_mut(at)
                            {
                                *slot = Some(id.clone().into());
                            }
                            doc.outline.push(Heading {
                                level: level as u8,
                                text: text.trim().to_string(),
                                id,
                                line: line_of(range.start),
                            });
                        }
                    }
                    TagEnd::Link | TagEnd::Image => in_link -= 1,
                    TagEnd::CodeBlock => in_code = false,
                    TagEnd::MetadataBlock(_) => in_meta = false,
                    _ => {}
                }
                if end == TagEnd::FootnoteDefinition {
                    buf.push(raw("</li>".into()));
                    if depth == 0 && open_html <= 0 {
                        notes.definitions.push_str(&write(&mut buf));
                    }
                } else if end == TagEnd::Image && wiki_images.pop() == Some(true) {
                    buf.push(raw("</span>".into()));
                } else {
                    buf.push(Event::End(end));
                }
            }
            Event::FootnoteReference(name) => {
                let n = notes.number(&name);
                buf.push(raw(format!(
                    "<sup class=\"fn\"><a href=\"#fn-{n}\">{n}</a></sup>"
                )));
            }
            Event::TaskListMarker(done) => {
                let rel = line_of(range.start) - block_line;
                let checked = if done { " checked" } else { "" };
                buf.push(raw(format!(
                    "<input type=\"checkbox\" data-task=\"{rel}\"{checked}>"
                )));
            }
            Event::InlineMath(tex) => buf.push(raw(math(&tex, false))),
            Event::DisplayMath(tex) => buf.push(raw(math(&tex, true))),
            Event::Text(t) if in_link == 0 && !in_code && !in_meta && t.contains("://") => {
                linkify(&t, &mut buf)
            }
            Event::Html(h) => {
                open_html += tag_balance(&h);
                buf.push(Event::Html(h));
            }
            other => buf.push(other),
        }

        if depth == 0 && open_html <= 0 && !buf.is_empty() {
            open_html = 0;
            push_block(&mut doc.blocks, block_line, write(&mut buf));
        }
    }

    if !buf.is_empty() {
        push_block(&mut doc.blocks, block_line, write(&mut buf));
    }
    if !notes.definitions.is_empty() {
        let html = format!("<ol class=\"footnotes\">{}</ol>", notes.definitions);
        push_block(&mut doc.blocks, newlines.len(), html);
    }

    doc.stats.chars = src.chars().count();
    doc.stats.minutes = doc.stats.words.div_ceil(220);
    doc
}

#[derive(Default)]
struct Footnotes {
    numbers: HashMap<String, usize>,
    definitions: String,
}

impl Footnotes {
    fn number(&mut self, name: &str) -> usize {
        let next = self.numbers.len() + 1;
        *self.numbers.entry(name.to_string()).or_insert(next)
    }
}

fn raw(html: String) -> Event<'static> {
    Event::InlineHtml(CowStr::from(html))
}

fn write(buf: &mut Vec<Event>) -> String {
    let mut out = String::new();
    html::push_html(&mut out, buf.drain(..));
    out
}

fn push_block(blocks: &mut Vec<Block>, line: usize, html: String) {
    if !html.trim().is_empty() {
        blocks.push(Block { line, html });
    }
}

fn count_words(text: &str) -> usize {
    text.split_whitespace()
        .filter(|w| w.chars().any(char::is_alphanumeric))
        .count()
}

fn unique_slug(text: &str, seen: &mut HashMap<String, usize>) -> String {
    let mut slug = String::new();
    for c in text.trim().chars() {
        if c.is_alphanumeric() || c == '_' {
            slug.extend(c.to_lowercase());
        } else if c.is_whitespace() || c == '-' {
            slug.push('-');
        }
    }
    if slug.is_empty() {
        slug.push_str("seccion");
    }
    let base = slug.clone();
    while seen.contains_key(&slug) {
        let n = seen.entry(base.clone()).or_insert(0);
        *n += 1;
        slug = format!("{base}-{n}");
    }
    seen.insert(slug.clone(), 0);
    slug
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn attribute(text: &str) -> String {
    escape(text).replace('"', "&quot;")
}

fn math(tex: &str, display: bool) -> String {
    use pulldown_latex::{config::DisplayMode, push_mathml, Parser, RenderConfig, Storage};
    let storage = Storage::new();
    let events: Result<Vec<_>, _> = Parser::new(tex, &storage).collect();
    let config = RenderConfig {
        display_mode: if display { DisplayMode::Block } else { DisplayMode::Inline },
        ..Default::default()
    };
    if let Ok(events) = events {
        let mut out = String::new();
        let events = events.into_iter().map(Ok::<_, pulldown_latex::ParserError>);
        if push_mathml(&mut out, events, config).is_ok() {
            return out;
        }
    }
    format!("<code class=\"math-error\">{}</code>", escape(tex))
}

/// Convierte las URL sueltas en enlaces, como hace GitHub.
fn linkify<'a>(text: &str, out: &mut Vec<Event<'a>>) {
    let mut rest = text;
    while let Some(at) = ["https://", "http://"].iter().filter_map(|p| rest.find(p)).min() {
        let tail = &rest[at..];
        let end = tail
            .find(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"'))
            .unwrap_or(tail.len());
        let mut url = &tail[..end];
        loop {
            let unbalanced = url.ends_with(')') && url.matches(')').count() > url.matches('(').count();
            if unbalanced || url.ends_with(['.', ',', ';', ':', '!', '?', '\'', '*', '_']) {
                url = &url[..url.len() - 1];
            } else {
                break;
            }
        }
        out.push(Event::Text(rest[..at].to_string().into()));
        if url.ends_with("://") {
            out.push(Event::Text(url.to_string().into()));
        } else {
            let href = escape(url).replace('"', "&quot;");
            out.push(raw(format!("<a href=\"{href}\">{}</a>", escape(url))));
        }
        rest = &tail[url.len()..];
    }
    if !rest.is_empty() {
        out.push(Event::Text(rest.to_string().into()));
    }
}

/// Etiquetas abiertas menos cerradas en un fragmento de HTML.
fn tag_balance(html: &str) -> i32 {
    const VOID: [&str; 11] = [
        "br", "hr", "img", "input", "meta", "link", "source", "wbr", "col", "area", "embed",
    ];
    let mut balance = 0;
    let mut rest = html;
    while let Some(at) = rest.find('<') {
        rest = &rest[at + 1..];
        if let Some(comment) = rest.strip_prefix("!--") {
            rest = comment.find("-->").map_or("", |e| &comment[e + 3..]);
            continue;
        }
        let closing = rest.starts_with('/');
        let name: String = rest
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect::<String>()
            .to_ascii_lowercase();
        let end = rest.find('>').unwrap_or(rest.len());
        let self_closing = rest[..end].ends_with('/');
        rest = &rest[end..];
        if name.is_empty() || VOID.contains(&name.as_str()) || self_closing {
            continue;
        }
        balance += if closing { -1 } else { 1 };
    }
    balance
}

#[cfg(test)]
mod tests {
    use super::*;

    fn html(src: &str) -> String {
        render(src).blocks.into_iter().map(|b| b.html).collect()
    }

    #[test]
    fn bloques_con_su_linea() {
        let d = render("# Hola\n\nUno\ndos\n\n---\n\n- a\n- b\n");
        let lines: Vec<_> = d.blocks.iter().map(|b| b.line).collect();
        assert_eq!(lines, [0, 2, 5, 7]);
    }

    #[test]
    fn indice_y_slugs_unicos() {
        let d = render("# Año *nuevo*\n\n## Uso\n\n## Uso\n\n## Uso-1\n");
        let ids: Vec<_> = d.outline.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, ["año-nuevo", "uso", "uso-1", "uso-1-1"]);
        assert_eq!(d.outline[0].text, "Año nuevo");
        assert_eq!(d.outline[2].line, 4);
        assert!(d.blocks[1].html.contains("id=\"uso\""));
    }

    #[test]
    fn tareas_apuntan_a_su_linea() {
        let h = html("intro\n\n- [ ] a\n- [x] b\n");
        assert!(h.contains("data-task=\"0\">"), "{h}");
        assert!(h.contains("data-task=\"1\" checked>"), "{h}");
    }

    #[test]
    fn notas_al_pie_numeradas_al_final() {
        let d = render("A[^x] y B[^y].\n\n[^x]: Nota **x**\n\n[^y]: Nota y\n\nFin\n");
        let last = &d.blocks.last().unwrap().html;
        assert!(last.starts_with("<ol class=\"footnotes\">"), "{last}");
        assert!(last.contains("<li id=\"fn-1\" value=\"1\">") && last.contains("fn-2"));
        assert!(d.blocks[0].html.contains("href=\"#fn-2\""));
    }

    #[test]
    fn matematicas() {
        assert!(html("$x^2$").contains("<math"));
        assert!(html("$$\\frac{1}{2}$$").contains("<mfrac"));
        assert!(html("$\\noexiste$").contains("math-error"));
    }

    #[test]
    fn enlaces_sueltos() {
        let h = html("Ver https://a.com/x_(y)?a=1&b=2. Y (http://b.com).");
        assert!(h.contains("<a href=\"https://a.com/x_(y)?a=1&amp;b=2\">"), "{h}");
        assert!(h.contains("<a href=\"http://b.com\">"), "{h}");
        assert!(!html("`https://a.com`").contains("<a"));
        assert_eq!(html("[https://a.com](https://b.com)").matches("<a").count(), 1);
    }

    #[test]
    fn enlaces_entre_notas() {
        let h = html("Ver [[Guía \"uno\"#Uso|la guía]] y [[Otra]].");
        assert!(h.contains("data-wiki=\"Guía &quot;uno&quot;#Uso\">la guía</a>"), "{h}");
        assert!(h.contains("data-wiki=\"Otra\">Otra</a>"), "{h}");
        let h = html("![[foto.png]] ![a](b.png) [x][[y]]");
        assert!(h.contains("<span data-wiki-embed=\"foto.png\">foto.png</span>"), "{h}");
        assert!(h.contains("<img src=\"b.png\" alt=\"a\""), "{h}");
        assert!(!html("`[[Otra]]`").contains("data-wiki"));
    }

    #[test]
    fn details_no_se_parte() {
        let d = render("<details>\n<summary>S</summary>\n\nHola **tú**\n\n</details>\n\nFin\n");
        assert_eq!(d.blocks.len(), 2, "{:?}", d.blocks);
        assert!(d.blocks[0].html.contains("<strong>tú</strong>"));
    }

    #[test]
    fn metadatos_ocultos_y_codigo() {
        let d = render("---\ntitle: x\n---\n\n```rust,ignore\nfn a() {}\n```\n");
        assert_eq!(d.blocks.len(), 1, "{:?}", d.blocks);
        assert!(d.blocks[0].html.contains("class=\"language-rust\""));
    }

    #[test]
    fn estadisticas() {
        let s = render("# Hola mundo\n\nTres palabras más — aquí\n").stats;
        assert_eq!(s.words, 6);
        assert_eq!(s.minutes, 1);
        assert_eq!(render("").stats, Stats::default());
    }

    #[test]
    fn entradas_raras_no_fallan() {
        for src in ["<", "<div", "[^", "- [ ]", "$$", "| a |\n|---", "<!--", "http://", "\u{0}é\r\n"] {
            render(src);
        }
    }
}
