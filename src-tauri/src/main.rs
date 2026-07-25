#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager, State};

/// Paths queued when a second instance launches before the webview has listeners.
struct PendingOpenPaths(Mutex<Vec<String>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedFile {
    path: String,
    content: String,
}

fn path_to_string(path: PathBuf) -> String {
    let s = path.to_string_lossy().to_string();
    // canonicalize() on Windows may prefix with \\?\
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        s
    }
}

fn is_openable_document(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "md" | "markdown" | "mdown" | "mkd" | "txt"
            )
        })
        .unwrap_or(false)
}

/// Collect document paths from process argv (Explorer / "Open with" / CLI).
/// Skips argv[0] (executable) and flag-like arguments.
fn paths_from_args(args: &[String]) -> Vec<String> {
    let mut paths = Vec::new();
    for arg in args.iter().skip(1) {
        let trimmed = arg.trim().trim_matches('"').trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        let path = PathBuf::from(trimmed);
        if !is_openable_document(&path) {
            continue;
        }
        // Prefer canonical absolute path when the file exists
        let resolved = if path.exists() {
            path.canonicalize().unwrap_or(path)
        } else {
            // Still pass through absolute paths (e.g. not yet written); skip bare names
            if path.is_absolute() {
                path
            } else {
                continue;
            }
        };
        let as_string = path_to_string(resolved);
        if !paths.iter().any(|p: &String| p.eq_ignore_ascii_case(&as_string)) {
            paths.push(as_string);
        }
    }
    paths
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn queue_and_emit_open_paths(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<PendingOpenPaths>() {
        if let Ok(mut guard) = state.0.lock() {
            for path in &paths {
                if !guard.iter().any(|p| p.eq_ignore_ascii_case(path)) {
                    guard.push(path.clone());
                }
            }
        }
    }
    let _ = app.emit("cli-open-files", paths);
}

#[tauri::command]
fn get_cli_file_paths() -> Vec<String> {
    let args: Vec<String> = std::env::args().collect();
    paths_from_args(&args)
}

/// Drain paths queued by single-instance (second process) while UI was starting.
#[tauri::command]
fn take_pending_open_paths(state: State<'_, PendingOpenPaths>) -> Vec<String> {
    state.0.lock().map(|mut g| std::mem::take(&mut *g)).unwrap_or_default()
}

#[tauri::command]
fn read_markdown_path(path: String) -> Result<OpenedFile, String> {
    let path = PathBuf::from(path.trim().trim_matches('"'));
    if !path.is_file() {
        return Err(format!("Файл не найден: {}", path.display()));
    }
    let content = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let resolved = path.canonicalize().unwrap_or(path);
    Ok(OpenedFile {
        path: path_to_string(resolved),
        content,
    })
}

#[tauri::command]
async fn open_markdown_file() -> Result<Option<OpenedFile>, String> {
    let file = rfd::AsyncFileDialog::new()
        .add_filter("Markdown", &["md", "markdown", "mdown", "txt"])
        .set_title("Открыть Markdown файл")
        .pick_file()
        .await;

    let Some(file) = file else {
        return Ok(None);
    };

    let path = file.path().to_path_buf();
    let content = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let resolved = path.canonicalize().unwrap_or(path);

    Ok(Some(OpenedFile {
        path: path_to_string(resolved),
        content,
    }))
}

#[tauri::command]
async fn write_markdown_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_markdown_file_as(
    content: String,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .add_filter("Markdown", &["md"])
        .set_title("Сохранить Markdown файл");

    if let Some(name) = default_name.as_deref().filter(|value| !value.is_empty()) {
        dialog = dialog.set_file_name(name);
    } else {
        dialog = dialog.set_file_name("document.md");
    }

    let file = dialog.save_file().await;
    let Some(file) = file else {
        return Ok(None);
    };

    let path = file.path().to_path_buf();
    std::fs::write(&path, content).map_err(|error| error.to_string())?;
    Ok(Some(path_to_string(path)))
}

#[tauri::command]
async fn save_html_file_as(
    content: String,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .add_filter("HTML", &["html"])
        .set_title("Экспортировать в HTML");

    if let Some(name) = default_name.as_deref().filter(|value| !value.is_empty()) {
        dialog = dialog.set_file_name(name);
    } else {
        dialog = dialog.set_file_name("document.html");
    }

    let file = dialog.save_file().await;
    let Some(file) = file else {
        return Ok(None);
    };

    let path = file.path().to_path_buf();
    std::fs::write(&path, content).map_err(|error| error.to_string())?;
    Ok(Some(path_to_string(path)))
}

#[tauri::command]
async fn save_bytes_file_as(
    bytes: Vec<u8>,
    default_name: Option<String>,
    filter_name: Option<String>,
    extensions: Option<Vec<String>>,
    title: Option<String>,
) -> Result<Option<String>, String> {
    let filter_name = filter_name.unwrap_or_else(|| "File".to_string());
    let extensions = extensions.unwrap_or_else(|| vec!["bin".to_string()]);
    let extension_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
    let dialog_title = title.unwrap_or_else(|| "Сохранить файл".to_string());

    let mut dialog = rfd::AsyncFileDialog::new()
        .add_filter(&filter_name, &extension_refs)
        .set_title(&dialog_title);

    if let Some(name) = default_name.as_deref().filter(|value| !value.is_empty()) {
        dialog = dialog.set_file_name(name);
    } else {
        let fallback = format!("document.{}", extensions.first().map(String::as_str).unwrap_or("bin"));
        dialog = dialog.set_file_name(&fallback);
    }

    let file = dialog.save_file().await;
    let Some(file) = file else {
        return Ok(None);
    };

    let path = file.path().to_path_buf();
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    Ok(Some(path_to_string(path)))
}

fn mime_from_path(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" | "jpe" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "tif" | "tiff" => "image/tiff",
        _ => "application/octet-stream",
    }
}

/// Read a local image and return a data URL for WebView preview.
/// Avoids asset-protocol encoding/scope issues on Windows.
#[tauri::command]
fn read_local_image_data_url(path: String) -> Result<String, String> {
    let path = std::path::Path::new(&path);
    if !path.is_file() {
        return Err(format!("Файл не найден: {}", path.display()));
    }

    const MAX_BYTES: u64 = 25 * 1024 * 1024;
    let meta = std::fs::metadata(path).map_err(|error| error.to_string())?;
    if meta.len() > MAX_BYTES {
        return Err(format!(
            "Изображение слишком большое ({} МБ). Максимум 25 МБ.",
            meta.len() / (1024 * 1024)
        ));
    }

    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    let mime = mime_from_path(path);
    use base64::Engine;
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}

/// Open a URL in the system default browser / handler.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Разрешены только http(s) URL".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn()
            .map_err(|error| error.to_string())?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|error| error.to_string())?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|error| error.to_string())?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
    {
        Err("Открытие URL не поддерживается на этой платформе".to_string())
    }
}

/// Download a Windows NSIS installer from `url` to a temp file and launch it.
#[tauri::command]
async fn download_and_run_installer(url: String) -> Result<String, String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Разрешены только http(s) URL".to_string());
    }

    let client = reqwest::Client::builder()
        .user_agent("MD-Editor-Updater/1.0")
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|error| error.to_string())?;

    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|error| format!("Не удалось скачать обновление: {error}"))?;

    if !response.status().is_success() {
        return Err(format!(
            "Ошибка загрузки обновления: HTTP {}",
            response.status()
        ));
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("Не удалось прочитать файл обновления: {error}"))?;

    if bytes.len() < 1024 {
        return Err("Файл обновления слишком маленький — возможно, ссылка неверна".to_string());
    }

    let file_name = url
        .rsplit('/')
        .next()
        .filter(|s| s.to_lowercase().ends_with(".exe"))
        .unwrap_or("MD-Editor-update-setup.exe");

    let temp_path = std::env::temp_dir().join(file_name);
    std::fs::write(&temp_path, &bytes).map_err(|error| error.to_string())?;

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(&temp_path)
            .spawn()
            .map_err(|error| format!("Не удалось запустить установщик: {error}"))?;
        return Ok(temp_path.to_string_lossy().to_string());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = temp_path;
        Err("Автоустановка доступна только в Windows-сборке".to_string())
    }
}

fn main() {
    tauri::Builder::default()
        .manage(PendingOpenPaths(Mutex::new(Vec::new())))
        // Must be registered early: second process exits and forwards argv here
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let paths = paths_from_args(&argv);
            queue_and_emit_open_paths(&app, paths);
            focus_main_window(&app);
        }))
        .invoke_handler(tauri::generate_handler![
            get_cli_file_paths,
            take_pending_open_paths,
            read_markdown_path,
            open_markdown_file,
            write_markdown_file,
            save_markdown_file_as,
            save_html_file_as,
            save_bytes_file_as,
            read_local_image_data_url,
            open_external_url,
            download_and_run_installer
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
