//! App nativa de Nebula Office Mark (Windows, Linux, macOS, Android e iOS).
//!
//! La interfaz solo puede tocar archivos de la carpeta de documentos o los que
//! la persona haya abierto expresamente; esa comprobación se hace aquí.

mod files;
#[cfg(desktop)]
mod update;

use files::{Doc, File, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
#[cfg(desktop)]
use tauri::Emitter;
#[cfg(desktop)]
use tauri_plugin_window_state::StateFlags;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Config {
    library: Option<PathBuf>,
    /// Archivos abiertos fuera de la carpeta, los más recientes al final.
    opened: Vec<PathBuf>,
}

struct App {
    config: Mutex<Config>,
    config_path: PathBuf,
    default_library: PathBuf,
    initial: Mutex<Option<PathBuf>>,
    /// Imágenes soltadas en la ventana, pendientes de copiar.
    dropped: Mutex<Vec<PathBuf>>,
}

impl App {
    fn library(&self) -> PathBuf {
        let chosen = self.config.lock().unwrap().library.clone();
        chosen.filter(|p| p.is_dir()).unwrap_or_else(|| self.default_library.clone())
    }

    fn check(&self, path: &Path) -> Result<()> {
        let plain = path.is_absolute() && !path.components().any(|c| c == Component::ParentDir);
        let known = path.starts_with(self.library())
            || self.config.lock().unwrap().opened.iter().any(|p| p == path);
        if plain && known && files::is_markdown(path) {
            Ok(())
        } else {
            Err("Mark no tiene acceso a ese archivo".into())
        }
    }

    fn save(&self) {
        if let Ok(json) = serde_json::to_string_pretty(&*self.config.lock().unwrap()) {
            if let Some(dir) = self.config_path.parent() {
                let _ = fs::create_dir_all(dir);
            }
            let _ = fs::write(&self.config_path, json);
        }
    }
}

/// Permite mostrar en la vista previa las imágenes de una carpeta.
fn allow_images(app: &AppHandle, dir: &Path) {
    let _ = app.asset_protocol_scope().allow_directory(dir, true);
}

/// Da acceso a un archivo que la persona ha elegido.
fn grant(app: &AppHandle, path: PathBuf) -> PathBuf {
    let state = app.state::<App>();
    if let Some(dir) = path.parent() {
        allow_images(app, dir);
    }
    {
        let mut config = state.config.lock().unwrap();
        config.opened.retain(|p| *p != path);
        config.opened.push(path.clone());
        let extra = config.opened.len().saturating_sub(30);
        config.opened.drain(..extra);
    }
    state.save();
    path
}

#[derive(Serialize)]
struct Library {
    name: String,
    files: Vec<File>,
}

#[tauri::command(async)]
fn list_docs(app: State<App>) -> Library {
    let root = app.library();
    let name = if cfg!(mobile) { "Documentos".into() } else { root.file_name().unwrap_or(root.as_os_str()).to_string_lossy().into_owned() };
    Library { name, files: files::list(&root) }
}

#[tauri::command(async)]
fn read_doc(app: State<App>, path: PathBuf) -> Result<Doc> {
    app.check(&path)?;
    files::read(&path)
}

#[tauri::command(async)]
fn write_doc(app: State<App>, path: PathBuf, text: String, expected: Option<f64>) -> Result<f64> {
    app.check(&path)?;
    files::write(&path, &text, expected)
}

#[tauri::command(async)]
fn create_doc(app: State<App>, name: String, text: String) -> Result<PathBuf> {
    files::create(&app.library(), &name, &text)
}

#[tauri::command(async)]
fn rename_doc(app: AppHandle, state: State<App>, path: PathBuf, name: String) -> Result<PathBuf> {
    state.check(&path)?;
    let to = files::rename(&path, &name)?;
    if !to.starts_with(state.library()) {
        grant(&app, to.clone());
    }
    Ok(to)
}

#[tauri::command(async)]
fn delete_doc(app: State<App>, path: PathBuf) -> Result<()> {
    app.check(&path)?;
    #[cfg(desktop)]
    return trash::delete(&path).map_err(|e| e.to_string());
    #[cfg(mobile)]
    return fs::remove_file(&path).map_err(|e| e.to_string());
}

#[tauri::command(async)]
fn open_file(app: AppHandle) -> Result<Vec<PathBuf>> {
    let dialog = app.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.add_filter("Markdown", &["md", "markdown", "txt"]);
    // En el móvil el archivo pertenece a otra app: se importa una copia.
    #[cfg(mobile)]
    {
        use tauri_plugin_fs::FsExt;
        let Some(picked) = dialog.blocking_pick_file() else { return Ok(vec![]) };
        let name = match &picked {
            tauri_plugin_dialog::FilePath::Path(p) => files::name_of(p),
            tauri_plugin_dialog::FilePath::Url(u) => u
                .to_file_path()
                .map(|p| files::name_of(&p))
                .unwrap_or_else(|_| "Importado".into()),
        };
        let text = app.fs().read_to_string(picked).map_err(|e| e.to_string())?;
        return files::create(&app.state::<App>().library(), &name, &text).map(|p| vec![p]);
    }
    #[cfg(desktop)]
    {
        let picked = dialog.blocking_pick_files().unwrap_or_default();
        Ok(picked.into_iter().filter_map(|p| p.into_path().ok()).map(|p| grant(&app, p)).collect())
    }
}

#[tauri::command(async)]
fn pick_folder(app: AppHandle) -> Result<bool> {
    #[cfg(desktop)]
    if let Some(picked) = app.dialog().file().blocking_pick_folder() {
        let dir = picked.into_path().map_err(|e| e.to_string())?;
        allow_images(&app, &dir);
        let state = app.state::<App>();
        state.config.lock().unwrap().library = Some(dir);
        state.save();
        return Ok(true);
    }
    let _ = app;
    Ok(false)
}

#[tauri::command(async)]
fn export_file(app: AppHandle, name: String, text: String) -> Result<bool> {
    use std::io::Write;
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let Some(target) = app.dialog().file().set_file_name(name).blocking_save_file() else {
        return Ok(false);
    };
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    let mut file = app.fs().open(target, options).map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Guarda el documento en otro sitio y da acceso al archivo nuevo.
#[tauri::command(async)]
fn save_as(app: AppHandle, name: String, text: String) -> Result<Option<PathBuf>> {
    #[cfg(desktop)]
    {
        let dialog = app.dialog().file().add_filter("Markdown", &["md", "markdown", "txt"]).set_file_name(name);
        let Some(picked) = dialog.blocking_save_file() else { return Ok(None) };
        let mut path = picked.into_path().map_err(|e| e.to_string())?;
        if !files::is_markdown(&path) {
            path.as_mut_os_string().push(".md");
            if path.exists() {
                return Err("ya hay un archivo con ese nombre".into());
            }
        }
        fs::write(&path, text).map_err(|e| e.to_string())?;
        Ok(Some(grant(&app, path)))
    }
    #[cfg(mobile)]
    {
        let _ = (app, name, text);
        Ok(None)
    }
}

/// Los bytes llegan en el cuerpo; el documento y el nombre, en cabeceras.
#[tauri::command(async)]
fn save_image(app: State<App>, request: tauri::ipc::Request) -> Result<String> {
    let header = |key: &str| {
        let value = request.headers().get(key).and_then(|v| v.to_str().ok()).ok_or("faltan datos")?;
        percent_encoding::percent_decode_str(value).decode_utf8().map(|s| s.into_owned()).map_err(|e| e.to_string())
    };
    let doc = PathBuf::from(header("doc")?);
    app.check(&doc)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("faltan datos".into()) };
    files::save_image(&doc, &header("name")?, bytes)
}

#[tauri::command(async)]
fn copy_image(app: State<App>, doc: PathBuf, path: PathBuf) -> Result<String> {
    app.check(&doc)?;
    let mut dropped = app.dropped.lock().unwrap();
    let at = dropped.iter().position(|p| *p == path).ok_or("Mark no tiene acceso a esa imagen")?;
    let path = dropped.remove(at);
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    files::save_image(&doc, &path.file_name().unwrap_or_default().to_string_lossy(), &bytes)
}

#[tauri::command]
fn initial_file(app: State<App>) -> Option<PathBuf> {
    app.initial.lock().unwrap().take()
}

/// La interfaz ya está dibujada. Hasta entonces la ventana está oculta, porque
/// se vería en blanco. Los colores son `--desk` en tokens.css.
#[cfg(desktop)]
#[tauri::command]
fn show_window(window: tauri::WebviewWindow, dark: bool) -> Result<()> {
    use tauri::window::Color;
    let desk = if dark { Color(0x08, 0x09, 0x0c, 0xff) } else { Color(0xdf, 0xe3, 0xec, 0xff) };
    window.set_background_color(Some(desk)).map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

/// Archivo Markdown indicado al abrir la app («Abrir con…»).
#[cfg(desktop)]
fn file_in_args(args: &[String], cwd: &Path) -> Option<PathBuf> {
    args.iter()
        .skip(1)
        .map(|a| cwd.join(a))
        .find(|p| files::is_markdown(p) && p.is_file())
        .and_then(|p| std::path::absolute(p).ok())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg_attr(mobile, allow(unused_mut))]
    let mut builder = tauri::Builder::default();

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
                if let Some(path) = file_in_args(&args, Path::new(&cwd)) {
                    let _ = app.emit("open-file", grant(app, path));
                }
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }))
            .plugin(
                // La ventana no se muestra al recuperar su tamaño, sino en `show_window`.
                tauri_plugin_window_state::Builder::default()
                    .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                    .build(),
            )
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(update::Next::default())
            .on_window_event(|window, event| {
                if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                    let app = window.app_handle();
                    let docs: Vec<_> = paths.iter().filter(|p| files::is_markdown(p)).map(|p| grant(app, p.clone())).collect();
                    if !docs.is_empty() {
                        let _ = app.emit("open-file", docs);
                    }
                    for path in paths.iter().filter(|p| files::is_image(p)) {
                        app.state::<App>().dropped.lock().unwrap().push(path.clone());
                        let _ = app.emit("drop-image", path);
                    }
                }
            });
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let paths = app.path();
            // En iOS y Android es la carpeta privada de la app.
            let documents = if cfg!(target_os = "android") { paths.app_data_dir()? } else { paths.document_dir().or_else(|_| paths.home_dir())? };
            let config_path = paths.app_config_dir()?.join("config.json");
            let config: Config = fs::read(&config_path)
                .ok()
                .and_then(|json| serde_json::from_slice(&json).ok())
                .unwrap_or_default();
            let opened = config.opened.clone();
            let state = App {
                config: Mutex::new(config),
                config_path,
                default_library: documents.join("Nebula Office").join("Mark"),
                initial: Mutex::new(None),
                dropped: Mutex::default(),
            };
            allow_images(app.handle(), &state.library());
            app.manage(state);
            for dir in opened.iter().filter_map(|p| p.parent()) {
                allow_images(app.handle(), dir);
            }
            #[cfg(desktop)]
            {
                let args: Vec<String> = std::env::args().collect();
                if let Some(path) = std::env::current_dir().ok().and_then(|cwd| file_in_args(&args, &cwd)) {
                    let path = grant(app.handle(), path);
                    *app.state::<App>().initial.lock().unwrap() = Some(path);
                }
                // Si la interfaz no llegara a cargar, la ventana aparece igualmente.
                if let Some(window) = app.get_webview_window("main") {
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(5));
                        if !window.is_visible().unwrap_or(true) {
                            let _ = window.show();
                        }
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_docs, read_doc, write_doc, create_doc, rename_doc, delete_doc, open_file,
            pick_folder, export_file, save_as, save_image, copy_image, initial_file,
            #[cfg(desktop)] show_window,
            #[cfg(desktop)] update::update_download,
            #[cfg(desktop)] update::update_restart,
            #[cfg(desktop)] update::update_discard,
            #[cfg(desktop)] update::finish
        ])
        .run(tauri::generate_context!())
        .expect("no se pudo iniciar Mark");
}
