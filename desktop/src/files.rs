//! Operaciones con archivos, sin depender de Tauri.

use serde::Serialize;
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

pub type Result<T> = std::result::Result<T, String>;

const MAX_DEPTH: usize = 6;
const MAX_FILES: usize = 3000;

#[derive(Serialize)]
pub struct File {
    pub key: PathBuf,
    pub name: String,
    pub dir: String,
    pub modified: f64,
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

pub fn list(root: &Path) -> Vec<File> {
    fn walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<File>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || out.len() >= MAX_FILES {
                continue;
            }
            // file_type no sigue enlaces: así no hay ciclos.
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if depth < MAX_DEPTH && name != "node_modules" && name != "target" {
                    walk(root, &path, depth + 1, out);
                }
            } else if is_markdown(&path) {
                let dir = dir.strip_prefix(root).unwrap_or(dir).to_string_lossy().replace('\\', "/");
                out.push(File { name: name_of(&path), dir, modified: modified(&path).unwrap_or(0.0), key: path });
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, 0, &mut out);
    out.sort_by(|a, b| b.modified.total_cmp(&a.modified));
    out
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

pub fn rename(path: &Path, name: &str) -> Result<PathBuf> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("md");
    let to = path.with_file_name(format!("{}.{ext}", safe_name(name)?));
    // En Windows, cambiar solo mayúsculas apunta al mismo archivo.
    let same = fs::canonicalize(&to).ok().is_some_and(|t| fs::canonicalize(path).ok() == Some(t));
    if to.exists() && !same {
        return Err("ya hay un documento con ese nombre".into());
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
        assert_eq!(list(dir.path()).len(), 2); // sin temporales olvidados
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
    fn lista_solo_markdown() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("sub/.git")).unwrap();
        fs::write(dir.path().join("sub/x.MD"), "").unwrap();
        fs::write(dir.path().join("sub/.git/y.md"), "").unwrap();
        fs::write(dir.path().join("z.png"), "").unwrap();
        let files = list(dir.path());
        assert_eq!(files.len(), 1);
        assert_eq!((files[0].name.as_str(), files[0].dir.as_str()), ("x", "sub"));
    }
}
