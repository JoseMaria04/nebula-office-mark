# Nebula Office Mark

Editor Markdown minimalista con vista previa en tiempo real. Forma parte de **Nebula Office**, una suite de apps en Rust. Sin cuentas y sin nube: tus archivos son tuyos.

Una sola interfaz y un solo motor en Rust para Windows, Linux, web, Android e iOS.

## Descargar

Cada versión se publica en **Releases**. Las compilaciones de cada cambio están en **Actions → Compilar**, en el apartado *Artifacts*.

| Dónde | Archivo |
| --- | --- |
| Windows | `Nebula Office Mark_…_x64-setup.exe` |
| Linux | `.deb`, `.rpm` o `.AppImage` |
| Web | `nebula-mark-web` y abre http://localhost:4321, o el `.zip` en cualquier hosting estático |
| Android | `Nebula-Office-Mark-android.apk` (64 bits) |
| iOS | Solo simulador, por ahora |

En las apps, los documentos son archivos `.md` normales en `Documentos/Nebula Office/Mark`. En la web se guardan en el navegador: no se sincronizan entre dispositivos, así que exporta lo que quieras conservar.

## Carpetas

Abre cualquier carpeta con `Ctrl Mayús O`, arrastrándola a la ventana o con `nebula-mark ruta/a/la/carpeta`. No hay que prepararla ni convertirla en nada, y Mark no guarda archivos suyos dentro.

- **Árbol** con subcarpetas, documentos e imágenes. Clic derecho para crear, renombrar, mover o eliminar; también se puede arrastrar.
- **Buscar en la carpeta** (`Ctrl Mayús F`): nombres y contenido, sin distinguir acentos ni mayúsculas.
- **Enlaces** entre documentos: `[texto](otra/nota.md)` y `[[Nota]]`, que Mark completa al escribir `[[`. `![[foto.png]]` muestra una imagen.
- Cada carpeta recuerda sus pestañas. `Ctrl` + clic abre en una pestaña nueva.

| Dónde | Carpetas |
| --- | --- |
| Windows y Linux | Cualquiera del disco |
| Web en Chrome y Edge | Cualquiera del disco, con permiso del navegador. Sus subcarpetas no se pueden mover ni renombrar |
| Web en otros navegadores | Se importa una copia de los documentos |
| Android e iOS | Las que crees dentro de Mark |

Al mover un documento, Mark ajusta sus enlaces relativos. Los que apuntan a él desde otros documentos no cambian; `[[Nota]]` sigue funcionando porque busca por nombre.

Las imágenes se copian en `imagenes/`, junto al documento. En la web se incrustan en el propio `.md`.

## Actualizaciones

Mark busca una versión nueva al abrirse y cada 6 horas. Para ello pregunta a GitHub; no envía nada de tus documentos.

| Dónde | Qué hace |
| --- | --- |
| Windows y Linux (AppImage) | La descarga y la instala al cerrar la app, o al momento si pulsas «Reiniciar ahora» |
| Linux (`.deb`, `.rpm`) y Android | Avisa y lleva a la descarga |
| Web | Avisa cuando su sitio se ha actualizado |

Se desactiva desde `Ctrl K` → «Activar o desactivar actualizaciones».

## Atajos

| Atajo | Acción |
| --- | --- |
| `Ctrl K` | Buscar documentos, títulos y comandos |
| `Ctrl N` (`Ctrl Alt N` en la web) / `Ctrl O` | Nuevo / abrir archivo |
| `Ctrl Mayús O` / `Ctrl Mayús F` | Abrir carpeta / buscar en ella |
| `Alt ←` / `Alt →` | Documento anterior / siguiente |
| `F2` / `Supr` | Renombrar / eliminar en el árbol |
| `Ctrl S` / `Ctrl Mayús S` | Guardar ya / guardar como |
| `Ctrl Tab` / `Ctrl W` | Cambiar / cerrar pestaña (en la app) |
| `Ctrl Z` / `Ctrl Y` | Deshacer / rehacer |
| `Ctrl Mayús I` | Insertar imagen (también se puede pegar o arrastrar) |
| `Ctrl +` / `Ctrl -` | Tamaño del texto |
| `Ctrl 1` `2` `3` | Editar, dividir, leer |
| `Ctrl .` | Modo concentración |
| `Ctrl B` `I` `E` | Negrita, cursiva, código |
| `Ctrl F` | Buscar y reemplazar |
| `Ctrl P` | Imprimir o guardar como PDF |

## Desarrollo

Hace falta Rust, Node 20+ y `rustup target add wasm32-unknown-unknown`.

```sh
npm install
npm run web         # versión web en http://localhost:4321
npm run app         # app de escritorio en desarrollo
npm run app:build   # instaladores para el sistema actual
cargo test -p mark-core -p nebula-mark
```

Para publicar la web basta con subir `dist/` a cualquier hosting estático con HTTPS; también se puede instalar como app desde el navegador. `nebula-mark-web --lan` la abre a tu red local.

Linux desde cualquier sistema con Docker:

```sh
npm run build
docker build -f packaging/linux.Dockerfile --output release/linux .
```

### Móvil

- **Android:** Android Studio con SDK y NDK instalados, y `ANDROID_HOME` y `NDK_HOME` definidos. Después `npx tauri android init` y `npx tauri android build --debug --apk`.
- **iOS:** solo en un Mac con Xcode. Después `npx tauri ios init` y `npx tauri ios dev`. Para un iPhone real hace falta firmar con una cuenta de Apple.

### Publicar una versión

Crea un tag y GitHub hace el resto: pone esa versión, compila todas las plataformas y publica los archivos en **Releases**.

```sh
git tag v0.1.0
git push origin v0.1.0
```

El APK de Android se firma siempre con la clave común de Nebula Office, guardada en los secretos `ANDROID_KEYSTORE_BASE64` y `ANDROID_KEYSTORE_PASSWORD` del repositorio.

Las actualizaciones automáticas van firmadas con `TAURI_SIGNING_PRIVATE_KEY`; la clave pública está en `desktop/tauri.conf.json`. Si se pierde la privada, las apps instaladas no podrán volver a actualizarse solas.

Con un sufijo, como `v0.2.0-beta.1`, se marca como versión preliminar. Si falla Windows, Linux, la web o Android no se publica nada; iOS se añade a la versión cuando termina. Para ensayar, lanza **Actions → Compilar → Run workflow** con una versión: crea un borrador que solo ve el equipo.

## Estructura

- `crates/core`: motor Markdown (bloques HTML, índice, estadísticas), compilado a WebAssembly
- `crates/server`: servidor web con la interfaz incrustada
- `desktop`: app nativa con Tauri (escritorio y móvil)
- `ui`: interfaz compartida

## Licencia

[AGPL-3.0](LICENSE), como el resto de Nebula Office. Puedes usar, modificar y compartir este programa; si distribuyes una versión modificada o la ofreces como servicio web, tiene que llevar la misma licencia y su código.

Las tipografías Geist y Newsreader incluidas tienen licencia SIL Open Font License.
