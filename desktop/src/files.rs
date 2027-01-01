//! Operaciones con archivos, sin depender de Tauri.

use serde::Serialize;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};
use std::{
    fs, io,
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
    time::{Duration, Instant, UNIX_EPOCH},
};

pub type Result<T> = std::result::Result<T, String>;

const MAX_DEPTH: usize = 24;
const MAX_ENTRIES: usize = 20_000;
/// Una carpeta enorme o un disco lento no dejan la app esperando.
const MAX_TIME: Duration = Duration::from_secs(6);
/// Al buscar se saltan los archivos mayores.
const MAX_SEARCHED: u64 = 4 * 1024 * 1024;
const MAX_FOUND: usize = 200;

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Dir,
    Doc,
    Image,
}

#[derive(Serialize)]
pub struct Entry {
    pub key: PathBuf,
    /// Sin extensión en los documentos.
    pub name: String,
    pub ext: String,
    /// Carpeta que lo contiene, relativa a la raíz y con `/`.
    pub dir: String,
    pub kind: Kind,
    pub modified: f64,
}

#[derive(Serialize)]
pub struct Tree {
    pub entries: Vec<Entry>,
    /// Había demasiado y falta una parte.
    pub partial: bool,
}

#[derive(Serialize)]
pub struct Doc {
    pub name: String,
    pub text: String,
    pub modified: f64,
}

pub fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ["md", "markdown", "txt"].contains(&e.to_ascii_lowercase().as_str()))
}

pub fn name_of(path: &Path) -> String {
    path.file_stem().unwrap_or_default().to_string_lossy().into_owned()
}

fn explain(e: io::Error) -> String {
    match e.kind() {
        io::ErrorKind::NotFound => "el archivo no existe".into(),
        io::ErrorKind::PermissionDenied => "no hay permiso para acceder al archivo".into(),
        io::ErrorKind::InvalidData => "no es un archivo de texto UTF-8".into(),
        _ => e.to_string(),
    }
}

fn modified(path: &Path) -> io::Result<f64> {
    let time = fs::metadata(path)?.modified()?;
    Ok(time.duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_micros() as f64 / 1000.0))
}

/// Carpetas, documentos e imágenes de `root`. Va por niveles: si hay que cortar,
/// falta lo más profundo.
pub fn list(root: &Path) -> Tree {
    let start = Instant::now();
    let mut tree = Tree { entries: Vec::new(), partial: false };
    let mut pending = VecDeque::from([(root.to_path_buf(), String::new(), 0)]);
    while let Some((path, dir, depth)) = pending.pop_front() {
        let Ok(entries) = fs::read_dir(&path) else { continue };
        for entry in entries.flatten() {
            if tree.entries.len() >= MAX_ENTRIES || start.elapsed() > MAX_TIME {
                tree.partial = true;
                return tree;
            }
            let path = entry.path();
            let file = entry.file_name().to_string_lossy().into_owned();
            // file_type no sigue enlaces: así no hay ciclos.
            let Ok(kind) = entry.file_type() else { continue };
            if file.starts_with('.') {
                continue;
            }
            let kind = if kind.is_dir() {
                if file == "node_modules" || file == "target" || file.starts_with('$') {
                    continue;
                }
                if depth < MAX_DEPTH {
                    let inner = if dir.is_empty() { file.clone() } else { format!("{dir}/{file}") };
                    pending.push_back((path.clone(), inner, depth + 1));
                }
                Kind::Dir
            } else if is_markdown(&path) {
                Kind::Doc
            } else if is_image(&path) {
                Kind::Image
            } else {
                continue;
            };
            tree.entries.push(Entry {
                name: if kind == Kind::Doc { name_of(&path) } else { file },
                ext: match kind {
                    Kind::Dir => String::new(),
                    _ => path.extension().unwrap_or_default().to_string_lossy().to_lowercase(),
                },
                modified: if kind == Kind::Doc { modified(&path).unwrap_or(0.0) } else { 0.0 },
                dir: dir.clone(),
                kind,
                key: path,
            });
        }
    }
    tree
}

/// Minúsculas y sin acentos.
pub fn fold(text: &str) -> String {
    text.nfd().filter(|c| !is_combining_mark(*c)).flat_map(char::to_lowercase).collect()
}

#[derive(Serialize)]
pub struct Hit {
    /// Línea del documento, desde 0.
    pub line: usize,
    pub text: String,
}

#[derive(Serialize)]
pub struct Found {
    pub key: PathBuf,
    pub hits: Vec<Hit>,
    /// Líneas con el texto, aunque no quepan en `hits`.
    pub total: usize,
}

/// Busca un texto dentro de los documentos. `stale` corta una búsqueda que ya
/// no interesa.
pub fn search(root: &Path, query: &str, stale: impl Fn() -> bool + Sync) -> Vec<Found> {
    let query = fold(query.trim());
    if query.is_empty() {
        return Vec::new();
    }
    let docs: Vec<Entry> = list(root).entries.into_iter().filter(|e| e.kind == Kind::Doc).collect();
    // Casi todo el tiempo se va en abrir archivos: varios hilos lo reparten.
    let (next, count) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let work = || {
        let mut out = Vec::new();
        while count.load(Relaxed) < MAX_FOUND && !stale() {
            let i = next.fetch_add(1, Relaxed);
            let Some(entry) = docs.get(i) else { break };
            if let Some(found) = search_in(&entry.key, &query) {
                count.fetch_add(1, Relaxed);
                out.push((i, found));
            }
        }
        out
    };
    let mut out: Vec<(usize, Found)> = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..8).map(|_| scope.spawn(work)).collect();
        threads.into_iter().flat_map(|t| t.join().unwrap_or_default()).collect()
    });
    out.sort_by_key(|(i, _)| *i);
    out.truncate(MAX_FOUND);
    out.into_iter().map(|(_, found)| found).collect()
}

fn search_in(path: &Path, query: &str) -> Option<Found> {
    if fs::metadata(path).ok()?.len() > MAX_SEARCHED {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    let mut found = Found { key: path.into(), hits: Vec::new(), total: 0 };
    for (line, text) in text.lines().enumerate() {
        let folded = fold(text);
        let Some(at) = folded.find(query) else { continue };
        found.total += 1;
        if found.hits.len() < 4 {
            // El trozo alrededor de la primera coincidencia.
            let before = folded[..at].chars().count().saturating_sub(24);
            let start = if text.chars().count() > 90 { before } else { 0 };
            let mut piece: String = text.chars().skip(start).take(160).collect();
            if start > 0 {
                piece.insert(0, '…');
            }
            found.hits.push(Hit { line, text: piece.trim().into() });
        }
    }
    (found.total > 0).then_some(found)
}

pub fn read(path: &Path) -> Result<Doc> {
    Ok(Doc {
        modified: modified(path).map_err(explain)?,
        text: fs::read_to_string(path).map_err(explain)?,
        name: name_of(path),
    })
}

/// Guarda sin dejar nunca el archivo a medias. Devuelve la nueva fecha, o los
/// errores `conflict` y `missing` que la interfaz sabe resolver.
pub fn write(path: &Path, text: &str, expected: Option<f64>) -> Result<f64> {
    let current = match modified(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err("missing".into()),
        Err(e) => return Err(explain(e)),
    };
    if expected.is_some_and(|e| (e - current).abs() > 0.01) {
        return Err("conflict".into());
    }
    let real = fs::canonicalize(path).map_err(explain)?; // respeta los enlaces simbólicos
    let meta = fs::metadata(&real).map_err(explain)?;
    if meta.permissions().readonly() {
        return Err("el archivo es de solo lectura".into());
    }
    let mut tmp = real.clone().into_os_string();
    tmp.push(".mark-tmp");
    let saved = fs::write(&tmp, text)
        .and_then(|_| fs::set_permissions(&tmp, meta.permissions()))
        .and_then(|_| fs::rename(&tmp, &real));
    if let Err(e) = saved {
        let _ = fs::remove_file(&tmp);
        return Err(explain(e));
    }
    modified(&real).map_err(explain)
}

/// Quita lo que algún sistema de archivos no admite.
fn safe_name(name: &str) -> Result<String> {
    let clean: String = name
        .chars()
        .map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { '-' } else { c })
        .collect();
    let clean: String = clean.trim().trim_matches('.').trim().chars().take(120).collect();
    if clean.is_empty() {
        return Err("el nombre no es válido".into());
    }
    Ok(clean)
}

pub fn create(dir: &Path, name: &str, text: &str) -> Result<PathBuf> {
    use std::io::Write;
    let name = safe_name(name)?;
    fs::create_dir_all(dir).map_err(explain)?;
    for n in 1.. {
        let file = if n == 1 { format!("{name}.md") } else { format!("{name} {n}.md") };
        let path = dir.join(file);
        match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                f.write_all(text.as_bytes()).map_err(explain)?;
                return Ok(path);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(explain(e)),
        }
    }
    unreachable!()
}

const IMAGES: [&str; 8] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"];

pub fn is_image(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| IMAGES.contains(&e.to_ascii_lowercase().as_str()))
}

/// Guarda una imagen en `imagenes/`, junto al documento, sin pisar ninguna.
/// Devuelve la ruta relativa que se escribe en el Markdown.
pub fn save_image(doc: &Path, name: &str, bytes: &[u8]) -> Result<String> {
    use std::io::Write;
    let name = safe_name(name)?;
    let name = Path::new(&name);
    if !is_image(name) {
        return Err("el formato de imagen no es compatible".into());
    }
    let (stem, ext) = (name_of(name), name.extension().unwrap_or_default().to_string_lossy());
    let dir = doc.parent().ok_or("el documento no tiene carpeta")?.join("imagenes");
    fs::create_dir_all(&dir).map_err(explain)?;
    for n in 1.. {
        let file = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem}-{n}.{ext}") };
        match fs::OpenOptions::new().write(true).create_new(true).open(dir.join(&file)) {
            Ok(mut f) => {
                f.write_all(bytes).map_err(explain)?;
                return Ok(format!("imagenes/{file}"));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(explain(e)),
        }
    }
    unreachable!()
}

pub fn create_dir(parent: &Path, name: &str) -> Result<PathBuf> {
    let name = safe_name(name)?;
    for n in 1.. {
        let path = parent.join(if n == 1 { name.clone() } else { format!("{name} {n}") });
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(explain(e)),
        }
    }
    unreachable!()
}

/// Cambia el nombre de una carpeta o de un archivo, que conserva su extensión.
pub fn rename(path: &Path, name: &str) -> Result<PathBuf> {
    let name = safe_name(name)?;
    let to = if path.is_dir() {
        path.with_file_name(name)
    } else {
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("md");
        path.with_file_name(format!("{name}.{ext}"))
    };
    // En Windows, cambiar solo mayúsculas apunta al mismo archivo.
    let same = fs::canonicalize(&to).ok().is_some_and(|t| fs::canonicalize(path).ok() == Some(t));
    if to.exists() && !same {
        return Err("ya hay algo con ese nombre".into());
    }
    fs::rename(path, &to).map_err(explain)?;
    Ok(to)
}

/// Mueve un archivo o una carpeta entera dentro de `dir`, sin pisar nada.
pub fn move_to(path: &Path, dir: &Path) -> Result<PathBuf> {
    if dir.starts_with(path) {
        return Err("una carpeta no puede ir dentro de sí misma".into());
    }
    let to = dir.join(path.file_name().ok_or("el nombre no es válido")?);
    if to == path {
        return Ok(to);
    }
    if to.exists() {
        return Err("en esa carpeta ya hay algo con ese nombre".into());
    }
    fs::rename(path, &to).map_err(explain)?;
    Ok(to)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crear_leer_guardar_renombrar() {
        let dir = tempfile::tempdir().unwrap();
        let a = create(dir.path(), "Nota: año?", "uno").unwrap();
        assert_eq!(name_of(&a), "Nota- año-");
        let b = create(dir.path(), "Nota: año?", "dos").unwrap();
        assert_eq!(name_of(&b), "Nota- año- 2");

        let doc = read(&a).unwrap();
        assert_eq!(doc.text, "uno");
        let m = write(&a, "cambio\r\n", Some(doc.modified)).unwrap();
        assert_eq!(fs::read(&a).unwrap(), b"cambio\r\n");
        write(&a, "otra vez", Some(m)).unwrap();

        assert!(rename(&a, &name_of(&b)).is_err());
        assert_eq!(read(&b).unwrap().text, "dos");
        let c = rename(&a, "nueva").unwrap();
        assert!(!a.exists() && c.exists());
        let c = rename(&c, "NUEVA").unwrap();
        assert_eq!(name_of(&c), "NUEVA");
        assert_eq!(list(dir.path()).entries.len(), 2); // sin temporales olvidados
    }

    #[test]
    fn detecta_cambios_externos_y_borrados() {
        let dir = tempfile::tempdir().unwrap();
        let a = create(dir.path(), "a", "uno").unwrap();
        let m = read(&a).unwrap().modified;
        std::thread::sleep(std::time::Duration::from_millis(30));
        fs::write(&a, "externo").unwrap();
        assert_eq!(write(&a, "mío", Some(m)).unwrap_err(), "conflict");
        assert_eq!(read(&a).unwrap().text, "externo");
        fs::remove_file(&a).unwrap();
        assert_eq!(write(&a, "mío", None).unwrap_err(), "missing");
    }

    #[test]
    fn nombres_que_no_salen_de_la_carpeta() {
        let dir = tempfile::tempdir().unwrap();
        let p = create(dir.path(), "../../fuera", "").unwrap();
        assert_eq!(p.parent().unwrap(), dir.path());
        assert!(create(dir.path(), " .. ", "").is_err());
    }

    #[test]
    fn imagenes_junto_al_documento() {
        let dir = tempfile::tempdir().unwrap();
        let doc = create(dir.path(), "a", "").unwrap();
        assert_eq!(save_image(&doc, "mi foto.PNG", b"1").unwrap(), "imagenes/mi foto.PNG");
        assert_eq!(save_image(&doc, "mi foto.PNG", b"2").unwrap(), "imagenes/mi foto-2.PNG");
        assert_eq!(fs::read(dir.path().join("imagenes/mi foto.PNG")).unwrap(), b"1");
        assert!(save_image(&doc, "virus.exe", b"").is_err());
        assert_eq!(save_image(&doc, "../../x.png", b"").unwrap().matches('/').count(), 1);
    }

    #[test]
    fn arbol_de_carpetas() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("sub/.git")).unwrap();
        fs::create_dir_all(root.join("sub/vacía")).unwrap();
        fs::create_dir_all(root.join("node_modules/x")).unwrap();
        fs::write(root.join("sub/vacía/x.MD"), "").unwrap();
        fs::write(root.join("sub/.git/y.md"), "").unwrap();
        fs::write(root.join("z.png"), "").unwrap();
        fs::write(root.join("programa.exe"), "").unwrap();
        let tree = list(root);
        let mut all: Vec<_> = tree.entries.iter().map(|e| (e.dir.as_str(), e.name.as_str(), e.kind)).collect();
        all.sort_by_key(|e| (e.0, e.1));
        assert_eq!(all, [("", "sub", Kind::Dir), ("", "z.png", Kind::Image), ("sub", "vacía", Kind::Dir), ("sub/vacía", "x", Kind::Doc)]);
        assert!(!tree.partial);
    }

    #[test]
    fn mover_y_renombrar_carpetas() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let a = create_dir(root, "a").unwrap();
        assert_eq!(create_dir(root, "a").unwrap(), root.join("a 2"));
        let doc = create(&a, "nota", "uno").unwrap();
        let b = rename(&root.join("a 2"), "b.1").unwrap();
        assert_eq!(b, root.join("b.1"));
        let moved = move_to(&a, &b).unwrap();
        assert!(!doc.exists() && moved.join("nota.md").exists());
        assert!(move_to(&b, &moved).is_err()); // dentro de sí misma
        create(root, "nota", "dos").unwrap();
        assert!(move_to(&root.join("nota.md"), &moved).is_err()); // no pisa
        assert_eq!(read(&moved.join("nota.md")).unwrap().text, "uno");
        assert_eq!(read(&root.join("nota.md")).unwrap().text, "dos");
    }

    #[test]
    fn buscar_en_la_carpeta() {
        let dir = tempfile::tempdir().unwrap();
        create(dir.path(), "a", "nada\nLa CANCIÓN del año\ncancion").unwrap();
        create(dir.path(), "b", &format!("{} canción {}", "ñ ".repeat(200), "x ".repeat(200))).unwrap();
        create(dir.path(), "c", "otra cosa").unwrap();
        let mut found = search(dir.path(), " cancion ", || false);
        found.sort_by(|a, b| a.key.cmp(&b.key));
        assert_eq!(found.len(), 2);
        assert_eq!((found[0].total, found[0].hits[0].line), (2, 1));
        assert!(found[1].hits[0].text.starts_with('…') && found[1].hits[0].text.contains("canción"));
        assert!(search(dir.path(), "cancion", || true).is_empty());
        assert!(search(dir.path(), "  ", || false).is_empty());
    }
}
