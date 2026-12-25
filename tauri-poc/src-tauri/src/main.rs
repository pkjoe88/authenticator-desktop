// Authenticator Tauri build — Rust shell around the real extension UI.
//
// PoC proved 2026-12-19: (1) existing Vue UI opens, (2) manual
// language switching works, (3) storage stays compatible with the
// Electron build (same storage.json format/path). 阿達 then approved
// the full migration; screen QR scan, backup save dialog and the
// sync-clock CORS workaround are ported here. Electron build remains
// the fallback until the Tauri build passes Windows real-machine
// verification.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod locales;

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, Window};

struct PendingScan {
    sender: std::sync::mpsc::Sender<Value>,
    image: image::RgbaImage,
    scale_factor: f64,
}

struct AppState {
    data_dir: PathBuf,
    store: Mutex<Map<String, Value>>, // { local: {...}, sync: {...} }
    session: Mutex<Map<String, Value>>,
    language: Mutex<String>, // "" = follow system
    alarms: Mutex<HashMap<String, u64>>,
    window_gen: Mutex<u64>,
    pending_scan: Mutex<Option<PendingScan>>,
    // Main-window labels being replaced by a language change; their
    // Destroyed event must not exit the app (a user closing the main
    // window must, or the hidden background window keeps the process
    // alive and reopening spawns a second, conflicting instance).
    replacing_windows: Mutex<std::collections::HashSet<String>>,
}

fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("AUTHENTICATOR_DATA_DIR") {
        return PathBuf::from(dir);
    }
    // Same place Electron uses: %APPDATA%\Authenticator on Windows,
    // ~/.config/Authenticator on Linux.
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Authenticator")
}

fn load_json_file(path: &PathBuf) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn load_store(dir: &PathBuf) -> Map<String, Value> {
    let mut store = Map::new();
    store.insert("local".into(), json!({}));
    store.insert("sync".into(), json!({}));
    if let Some(Value::Object(parsed)) = load_json_file(&dir.join("storage.json")) {
        for area in ["local", "sync"] {
            if let Some(v @ Value::Object(_)) = parsed.get(area) {
                store.insert(area.into(), v.clone());
            }
        }
    }
    store
}

fn save_store(state: &AppState) {
    let _ = std::fs::create_dir_all(&state.data_dir);
    let store = state.store.lock().unwrap();
    let _ = std::fs::write(
        state.data_dir.join("storage.json"),
        Value::Object(store.clone()).to_string(),
    );
}

fn load_language(dir: &PathBuf) -> String {
    if let Some(v) = load_json_file(&dir.join("desktop-settings.json")) {
        if let Some(lang) = v.get("language").and_then(|l| l.as_str()) {
            if locales::LOCALES.iter().any(|(code, _)| *code == lang) {
                return lang.to_string();
            }
        }
    }
    String::new()
}

/* Locale resolution mirrors the Electron preload: Electron/sys locale
 * "zh-TW" must map to the "zh_TW" folder, zh-HK -> zh_TW, zh-Hans ->
 * zh_CN, nb/nn -> no, then base language, then English. */
fn resolve_locale(pref: &str) -> String {
    let raw = if !pref.is_empty() {
        pref.to_string()
    } else {
        sys_locale::get_locale().unwrap_or_else(|| "en".into())
    };
    let underscored = raw.replace('-', "_");
    let base = raw.split('-').next().unwrap_or("en").to_lowercase();
    let mut candidates = vec![underscored];
    if base == "zh" {
        let lower = raw.to_lowercase();
        if lower.contains("hant") || lower.contains("hk") || lower.contains("mo") || lower.contains("tw") {
            candidates.push("zh_TW".into());
        } else {
            candidates.push("zh_CN".into());
        }
    }
    if base == "nb" || base == "nn" {
        candidates.push("no".into());
    }
    candidates.push(base);
    candidates.push("en".into());
    for cand in candidates {
        if locales::LOCALES.iter().any(|(code, _)| *code == cand) {
            return cand;
        }
    }
    "en".into()
}

fn merged_messages(resolved: &str) -> Value {
    let mut merged = Map::new();
    for code in ["en", resolved] {
        if let Some((_, text)) = locales::LOCALES.iter().find(|(c, _)| *c == code) {
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(text) {
                for (k, v) in obj {
                    merged.insert(k, v);
                }
            }
        }
    }
    Value::Object(merged)
}

fn init_script(state: &AppState) -> String {
    let pref = state.language.lock().unwrap().clone();
    let resolved = resolve_locale(&pref);
    let manifest: Value =
        serde_json::from_str(include_str!("../../../app/ext/manifest.json"))
            .unwrap_or_else(|_| json!({"version": "8.0.2", "name": "Authenticator"}));
    let poc = json!({
        "messages": merged_messages(&resolved),
        "locale": resolved,
        "languagePreference": pref,
        "manifest": manifest,
        "test": std::env::var("AUTH_POC_TEST").is_ok(),
    });
    format!(
        "window.__AUTH_POC__ = {};\n{}",
        poc,
        include_str!("../../shim.js")
    )
}

fn create_windows(app: &AppHandle, state: &AppState) -> tauri::Result<(String, String)> {
    let gen = {
        let mut g = state.window_gen.lock().unwrap();
        *g += 1;
        *g
    };
    let script = init_script(state);
    let background_label = format!("background-{}", gen);
    let main_label = format!("main-{}", gen);
    WebviewWindowBuilder::new(
        app,
        &background_label,
        WebviewUrl::App("background.html".into()),
    )
    .title("Authenticator")
    .inner_size(10.0, 10.0)
    .visible(false)
    .initialization_script(&script)
    .build()?;
    WebviewWindowBuilder::new(app, &main_label, WebviewUrl::App("view/popup.html".into()))
        .title("Authenticator")
        .inner_size(400.0, 660.0)
        .min_inner_size(320.0, 480.0)
        .initialization_script(&script)
        .build()?;
    Ok((main_label, background_label))
}

/* ---------------- commands: storage ---------------- */

#[tauri::command]
fn storage_get(state: State<AppState>, area: String, keys: Value) -> Value {
    let data: Map<String, Value> = if area == "session" {
        state.session.lock().unwrap().clone()
    } else {
        match state.store.lock().unwrap().get(&area) {
            Some(Value::Object(obj)) => obj.clone(),
            _ => Map::new(),
        }
    };
    match &keys {
        Value::Null => Value::Object(data),
        Value::String(k) => {
            let mut out = Map::new();
            if let Some(v) = data.get(k) {
                out.insert(k.clone(), v.clone());
            }
            Value::Object(out)
        }
        Value::Array(list) => {
            let mut out = Map::new();
            for k in list.iter().filter_map(|v| v.as_str()) {
                if let Some(v) = data.get(k) {
                    out.insert(k.to_string(), v.clone());
                }
            }
            Value::Object(out)
        }
        Value::Object(defaults) => {
            let mut out = Map::new();
            for (k, default) in defaults {
                out.insert(k.clone(), data.get(k).cloned().unwrap_or_else(|| default.clone()));
            }
            Value::Object(out)
        }
        _ => Value::Object(data),
    }
}

#[tauri::command]
fn storage_set(state: State<AppState>, area: String, items: Value) {
    let items = match items {
        Value::Object(obj) => obj,
        _ => return,
    };
    if area == "session" {
        let mut session = state.session.lock().unwrap();
        for (k, v) in items {
            session.insert(k, v);
        }
        return;
    }
    {
        let mut store = state.store.lock().unwrap();
        let entry = store
            .entry(area)
            .or_insert_with(|| json!({}));
        if let Value::Object(obj) = entry {
            for (k, v) in items {
                obj.insert(k, v);
            }
        }
    }
    save_store(&state);
}

#[tauri::command]
fn storage_remove(state: State<AppState>, area: String, keys: Value) {
    let list: Vec<String> = match &keys {
        Value::String(k) => vec![k.clone()],
        Value::Array(a) => a.iter().filter_map(|v| v.as_str().map(String::from)).collect(),
        _ => vec![],
    };
    if area == "session" {
        let mut session = state.session.lock().unwrap();
        for k in &list {
            session.remove(k);
        }
        return;
    }
    {
        let mut store = state.store.lock().unwrap();
        if let Some(Value::Object(obj)) = store.get_mut(&area) {
            for k in &list {
                obj.remove(k);
            }
        }
    }
    save_store(&state);
}

#[tauri::command]
fn storage_clear(state: State<AppState>, area: String) {
    if area == "session" {
        state.session.lock().unwrap().clear();
        return;
    }
    state.store.lock().unwrap().insert(area, json!({}));
    save_store(&state);
}

/* ---------------- commands: language ---------------- */

#[tauri::command]
fn set_language(app: AppHandle, state: State<AppState>, language: String) -> bool {
    if !language.is_empty() && !locales::LOCALES.iter().any(|(code, _)| *code == language) {
        return false;
    }
    {
        let mut current = state.language.lock().unwrap();
        if *current == language {
            return true;
        }
        *current = language.clone();
    }
    let _ = std::fs::create_dir_all(&state.data_dir);
    let _ = std::fs::write(
        state.data_dir.join("desktop-settings.json"),
        json!({ "language": language }).to_string(),
    );
    // Tauri initialization scripts are fixed at window creation, so
    // a language change needs fresh windows. Recreating windows in
    // the same process proved unreliable on Windows (the new window
    // silently never appears, leaving the old one marked as
    // "replacing" so closing it never exits). Restart the process
    // instead: a detached helper relaunches the exe after this
    // process exits (single-instance lock freed by then), and the
    // new process reads the language just written above.
    if let Ok(exe) = std::env::current_exe() {
        #[cfg(target_os = "windows")]
        {
            // Relaunch via a temp .bat: nested quoting through
            // cmd /C start mangles the path (observed: Windows
            // "cannot find '\\\\'").
            let bat = state.data_dir.join("restart-authenticator.bat");
            let content = format!(
                "@echo off\r\nping -n 2 127.0.0.1 >nul\r\nstart \"\" \"{}\"\r\ndel \"%~f0\"\r\n",
                exe.display()
            );
            if std::fs::write(&bat, content).is_ok() {
                let _ = std::process::Command::new("cmd")
                    .arg("/C")
                    .arg(&bat)
                    .spawn();
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = std::process::Command::new("sh")
                .args(["-c", &format!("sleep 1; exec \"{}\"", exe.display())])
                .spawn();
        }
    }
    std::process::exit(0);
}

/* ---------------- commands: messaging / windows / alarms ---------------- */

#[tauri::command]
fn runtime_send_message(app: AppHandle, window: Window, message: Value) {
    for (label, _) in app.webview_windows() {
        if label != window.label() {
            let _ = app.emit_to(&label, "authenticator:runtime-message", message.clone());
        }
    }
}

fn open_external(url: &str) {
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd").args(["/C", "start", "", url]).spawn();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
}

#[tauri::command]
fn tabs_create(app: AppHandle, state: State<AppState>, props: Value) -> Value {
    let url = props.get("url").and_then(|u| u.as_str()).unwrap_or("");
    if (url.starts_with("http://") || url.starts_with("https://"))
        && !url.contains("tauri.localhost")
    {
        open_external(url);
        return json!({"id": -1, "url": url, "active": true, "windowId": 1});
    }
    let _ = windows_create(app, state, props.clone());
    json!({"id": 1, "url": url, "active": true, "windowId": 1})
}

#[tauri::command]
fn windows_create(app: AppHandle, state: State<AppState>, props: Value) -> Value {
    let url = props
        .get("url")
        .and_then(|u| u.as_str())
        .unwrap_or("/view/popup.html")
        .trim_start_matches('/')
        .to_string();
    let width = props.get("width").and_then(|v| v.as_f64()).unwrap_or(400.0);
    let height = props.get("height").and_then(|v| v.as_f64()).unwrap_or(660.0);
    let gen = {
        let mut g = state.window_gen.lock().unwrap();
        *g += 1;
        *g
    };
    let _ = WebviewWindowBuilder::new(
        &app,
        format!("popout-{}", gen),
        WebviewUrl::App(url.into()),
    )
    .title("Authenticator")
    .inner_size(width, height)
    .initialization_script(&init_script(&state))
    .build();
    json!({"id": gen, "focused": true})
}

#[tauri::command]
fn alarms_create(app: AppHandle, state: State<AppState>, name: String, alarm_info: Value) {
    let delay_min = alarm_info
        .get("delayInMinutes")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let period_min = alarm_info
        .get("periodInMinutes")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let gen = {
        let mut alarms = state.alarms.lock().unwrap();
        let g = alarms.get(&name).copied().unwrap_or(0) + 1;
        alarms.insert(name.clone(), g);
        g
    };
    std::thread::spawn(move || {
        let mut first = true;
        loop {
            let wait_min = if first { delay_min } else { period_min };
            first = false;
            std::thread::sleep(std::time::Duration::from_secs_f64((wait_min * 60.0).max(0.0)));
            let still_current = app
                .state::<AppState>()
                .alarms
                .lock()
                .unwrap()
                .get(&name)
                .copied()
                == Some(gen);
            if !still_current {
                return;
            }
            let _ = app.emit("authenticator:alarm", name.clone());
            if period_min <= 0.0 {
                return;
            }
        }
    });
}

#[tauri::command]
fn alarms_clear(state: State<AppState>, name: String) -> bool {
    state.alarms.lock().unwrap().remove(&name).is_some()
}

#[tauri::command]
fn alarms_clear_all(state: State<AppState>) -> bool {
    state.alarms.lock().unwrap().clear();
    true
}

/* ---------------- commands: screen QR scan ----------------
 * Mirrors the Electron flow: capture the primary display FIRST (so
 * the overlay never appears in the screenshot), then a fullscreen
 * transparent overlay where the user drags a rectangle; the overlay
 * reports CSS-pixel coordinates, cropped with the scale factor. */

fn finish_scan(app: &AppHandle, state: &AppState, result: Value) {
    if let Some(pending) = state.pending_scan.lock().unwrap().take() {
        let _ = pending.sender.send(result);
    }
    if let Some(overlay) = app.get_webview_window("scan-overlay") {
        let _ = overlay.close();
    }
}

#[tauri::command]
async fn scan_qr(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    if state.pending_scan.lock().unwrap().is_some() {
        return Ok(json!({"cancelled": true}));
    }
    let monitor = app
        .primary_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("no primary monitor")?;
    let scale_factor = monitor.scale_factor();
    let pos = *monitor.position();
    let size = *monitor.size();

    // Capture before the overlay exists.
    let image = tauri::async_runtime::spawn_blocking(|| -> Result<image::RgbaImage, String> {
        let monitors = xcap::Monitor::all().map_err(|e| e.to_string())?;
        let primary = monitors
            .iter()
            .find(|m| m.is_primary().unwrap_or(false))
            .or_else(|| monitors.first())
            .ok_or("no monitor to capture")?;
        primary.capture_image().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    // JPEG copy of the capture for the overlay background (the
    // overlay window itself is opaque on Windows WebView2).
    let scan_image_script = {
        use base64::Engine;
        let rgb = image::DynamicImage::ImageRgba8(image.clone()).to_rgb8();
        let mut jpeg = Vec::new();
        let mut cursor = std::io::Cursor::new(&mut jpeg);
        let _ = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 80)
            .encode_image(&rgb);
        format!(
            "window.__SCAN_IMAGE__ = \"data:image/jpeg;base64,{}\";",
            base64::engine::general_purpose::STANDARD.encode(&jpeg)
        )
    };

    let (sender, receiver) = std::sync::mpsc::channel::<Value>();
    *state.pending_scan.lock().unwrap() = Some(PendingScan {
        sender,
        image,
        scale_factor,
    });

    let overlay = WebviewWindowBuilder::new(
        &app,
        "scan-overlay",
        WebviewUrl::App("overlay.html".into()),
    )
    .title("Scan QR Code")
    .position(pos.x as f64 / scale_factor, pos.y as f64 / scale_factor)
    .inner_size(size.width as f64 / scale_factor, size.height as f64 / scale_factor)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .initialization_script(&init_script(&state))
    .initialization_script(&scan_image_script)
    .build()
    .map_err(|e| e.to_string())?;
    let _ = overlay.set_focus();

    // Wait for overlay_done / overlay_cancel (or overlay closed).
    let result = tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv_timeout(std::time::Duration::from_secs(300))
            .unwrap_or_else(|_| json!({"cancelled": true}))
    })
    .await
    .unwrap_or_else(|_| json!({"cancelled": true}));
    // Timeout path: clear any leftover pending scan + overlay.
    if state.pending_scan.lock().unwrap().is_some() {
        finish_scan(&app, &state, json!({"cancelled": true}));
    }
    Ok(result)
}

#[tauri::command]
fn overlay_done(app: AppHandle, state: State<AppState>, rect: Value) {
    let pending = state.pending_scan.lock().unwrap().take();
    let Some(pending) = pending else { return };
    let get = |k: &str| rect.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let sf = pending.scale_factor;
    let (iw, ih) = pending.image.dimensions();
    let x = ((get("x") * sf).round() as i64).clamp(0, iw as i64) as u32;
    let y = ((get("y") * sf).round() as i64).clamp(0, ih as i64) as u32;
    let width = ((get("width") * sf).round() as u32).min(iw.saturating_sub(x));
    let height = ((get("height") * sf).round() as u32).min(ih.saturating_sub(y));
    if width < 10 || height < 10 {
        let _ = pending.sender.send(json!({"cancelled": true}));
    } else {
        let cropped = image::imageops::crop_imm(&pending.image, x, y, width, height).to_image();
        let mut png: Vec<u8> = Vec::new();
        let encoded = image::DynamicImage::ImageRgba8(cropped)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .is_ok();
        if encoded {
            use base64::Engine;
            let data_url = format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&png)
            );
            let _ = pending
                .sender
                .send(json!({"cancelled": false, "dataUrl": data_url}));
        } else {
            let _ = pending.sender.send(json!({"cancelled": true}));
        }
    }
    if let Some(overlay) = app.get_webview_window("scan-overlay") {
        let _ = overlay.close();
    }
}

#[tauri::command]
fn overlay_cancel(app: AppHandle, state: State<AppState>) {
    finish_scan(&app, &state, json!({"cancelled": true}));
}

/* ---------------- commands: backup save + sync clock ---------------- */

#[tauri::command]
async fn save_backup(filename: String, content: String) -> Result<bool, String> {
    // Test hook: write straight to a known path, no dialog.
    if let Ok(path) = std::env::var("AUTH_TEST_SAVE_PATH") {
        std::fs::write(&path, &content).map_err(|e| e.to_string())?;
        return Ok(true);
    }
    let safe_name = std::path::Path::new(&filename)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "authenticator.json".into());
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = rfd::FileDialog::new()
            .set_title("Save backup")
            .set_file_name(&safe_name)
            .save_file()
        else {
            return Ok(false);
        };
        std::fs::write(&path, &content).map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn sync_clock_date() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| {
        // Respect a proxy from the environment when present (the VM
        // test environment needs one; a normal Windows desktop won't
        // have these set and goes direct).
        let proxy = std::env::var("https_proxy")
            .or_else(|_| std::env::var("HTTPS_PROXY"))
            .ok()
            .and_then(|url| ureq::Proxy::new(&url).ok());
        let config = ureq::config::Config::builder()
            .timeout_global(Some(std::time::Duration::from_secs(5)))
            .proxy(proxy)
            // OS certificate store, so corporate/VM proxy CAs and the
            // Windows root store both work.
            .tls_config(
                ureq::tls::TlsConfig::builder()
                    .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                    .build(),
            )
            .build();
        let agent = ureq::Agent::new_with_config(config);
        let response = match agent.head("https://www.google.com/generate_204").call() {
            Ok(r) => r,
            Err(e) => {
                eprintln!("[sync-clock] request failed: {}", e);
                return None;
            }
        };
        response
            .headers()
            .get("date")
            .and_then(|v| v.to_str().ok())
            .map(String::from)
    })
    .await
    .ok()
    .flatten()
}

/* PoC self-test hook: JS phases report here; lines go to stdout and
 * <data_dir>/poc-test.log so the driver can assert on them. */
#[tauri::command]
fn poc_log(state: State<AppState>, message: String) {
    println!("[poc] {}", message);
    let _ = std::fs::create_dir_all(&state.data_dir);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(state.data_dir.join("poc-test.log"))
    {
        let _ = writeln!(f, "{}", message);
    }
}

fn main() {
    let dir = data_dir();
    let state = AppState {
        store: Mutex::new(load_store(&dir)),
        session: Mutex::new(Map::new()),
        language: Mutex::new(load_language(&dir)),
        alarms: Mutex::new(HashMap::new()),
        window_gen: Mutex::new(0),
        pending_scan: Mutex::new(None),
        replacing_windows: Mutex::new(std::collections::HashSet::new()),
        data_dir: dir,
    };
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // Second launch: focus the existing main window instead
            // of starting a conflicting second process.
            for (label, win) in app.webview_windows() {
                if label.starts_with("main-") {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        }))
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            storage_get,
            storage_set,
            storage_remove,
            storage_clear,
            set_language,
            runtime_send_message,
            tabs_create,
            windows_create,
            alarms_create,
            alarms_clear,
            alarms_clear_all,
            scan_qr,
            overlay_done,
            overlay_cancel,
            save_backup,
            sync_clock_date,
            poc_log
        ])
        .on_window_event(|window, event| {
            // User closed the main window: exit, even though the
            // hidden background window still exists. Language-change
            // replacements are exempt (label recorded in state).
            if window.label().starts_with("main-")
                && matches!(
                    event,
                    tauri::WindowEvent::CloseRequested { .. }
                        | tauri::WindowEvent::Destroyed
                )
            {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                let was_replacement = state
                    .replacing_windows
                    .lock()
                    .unwrap()
                    .contains(window.label());
                if !was_replacement {
                    // Hard exit: app.exit() from a window event can
                    // hang in WebView2 cleanup on Windows, leaving
                    // the process in Task Manager with no window.
                    // Storage writes are synchronous, so this is safe.
                    std::process::exit(0);
                }
            }
            // Overlay closed some other way (Alt+F4) — treat as cancel.
            if window.label() == "scan-overlay"
                && matches!(event, tauri::WindowEvent::Destroyed)
            {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                if state.pending_scan.lock().unwrap().is_some() {
                    finish_scan(&app, &state, json!({"cancelled": true}));
                }
            }
        })
        .setup(|app| {
            let state = app.state::<AppState>();
            create_windows(app.handle(), &state)?;
            if std::env::var("AUTH_POC_TEST").is_ok() {
                let handle = app.handle().clone();
                std::thread::spawn(move || poc_test_phases(handle));
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Authenticator Tauri PoC");
}

/* Self-test orchestration (AUTH_POC_TEST=1): drives the real UI through
 * eval in phases, because a language change recreates the windows.
 * Test secret only (JBSWY3DPEHPK3PXP), never real user secrets. */
fn poc_test_phases(app: AppHandle) {
    fn main_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
        app.webview_windows()
            .into_iter()
            .filter(|(label, _)| label.starts_with("main-"))
            .max_by_key(|(label, _)| label.clone())
            .map(|(_, win)| win)
    }
    fn eval_phase(app: &AppHandle, js: &str) {
        if let Some(win) = main_window(app) {
            let _ = win.eval(js);
        }
    }
    let sleep = |secs: u64| std::thread::sleep(std::time::Duration::from_secs(secs));

    sleep(4);
    eval_phase(&app, r#"
      (async () => {
        const log = (m) => window.__TAURI_INTERNALS__.invoke('poc_log', {message: m});
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        await log('A href: ' + location.href + ' ready: ' + document.readyState + ' html-len: ' + document.documentElement.outerHTML.length + ' chrome: ' + Boolean(window.chrome));
        await log('A body-head: ' + document.body.innerText.slice(0, 80).replace(/\n/g, ' / '));
        await log('A language-pref: [' + window.__AUTHENTICATOR_DESKTOP_API__.getLanguage() + '] ui: ' + chrome.i18n.getUILanguage());
        document.getElementById('i-menu').click(); await wait(700);
        const pref = [...document.querySelectorAll('p')].find(p => p.title === 'Preferences');
        await log('A preferences-item: ' + Boolean(pref));
        if (pref) pref.click(); await wait(700);
        const sel = [...document.querySelectorAll('select')].find(s => s.querySelector('option[value="zh_TW"]'));
        await log('A language-options: ' + (sel ? sel.options.length : 0));
        if (sel) { sel.value = 'ja'; sel.dispatchEvent(new Event('input', {bubbles:true})); sel.dispatchEvent(new Event('change', {bubbles:true})); }
      })();
    "#);
    sleep(4);
    eval_phase(&app, r#"
      (async () => {
        const log = (m) => window.__TAURI_INTERNALS__.invoke('poc_log', {message: m});
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        await log('B language-pref: [' + window.__AUTHENTICATOR_DESKTOP_API__.getLanguage() + '] ui: ' + chrome.i18n.getUILanguage());
        document.getElementById('i-menu').click(); await wait(700);
        const pref = [...document.querySelectorAll('p')].find(p => p.title === '設定');
        await log('B preferences-item-ja: ' + Boolean(pref));
        if (pref) pref.click(); await wait(700);
        await log('B has-theme-ja: ' + document.body.innerText.includes('テーマ'));
        const sel = [...document.querySelectorAll('select')].find(s => s.querySelector('option[value="zh_TW"]'));
        await log('B select-value: ' + (sel ? sel.value : 'none'));
        if (sel) { sel.value = 'zh_TW'; sel.dispatchEvent(new Event('input', {bubbles:true})); sel.dispatchEvent(new Event('change', {bubbles:true})); }
      })();
    "#);
    sleep(4);
    eval_phase(&app, r#"
      (async () => {
        const log = (m) => window.__TAURI_INTERNALS__.invoke('poc_log', {message: m});
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        await log('C language-pref: [' + window.__AUTHENTICATOR_DESKTOP_API__.getLanguage() + '] ui: ' + chrome.i18n.getUILanguage());
        document.getElementById('i-menu').click(); await wait(700);
        const pref = [...document.querySelectorAll('p')].find(p => p.title === '偏好設定');
        if (pref) pref.click(); await wait(700);
        await log('C has-language-zh: ' + document.body.innerText.includes('語言'));
        document.getElementById('i-menu').click(); await wait(500);
        document.getElementById('i-plus').click(); await wait(700);
        const manual = [...document.querySelectorAll('button')].find(b => b.textContent.includes('手動輸入'));
        await log('C manual-entry-btn: ' + Boolean(manual));
        if (manual) manual.click(); await wait(700);
        const byLabel = (text) => {
          const label = [...document.querySelectorAll('label')].find(l => l.textContent.trim() === text);
          return label ? label.parentElement.querySelector('input') : null;
        };
        const setVal = (el, v) => { el.focus(); document.execCommand('selectAll', false, null); document.execCommand('insertText', false, v); el.dispatchEvent(new Event('input', {bubbles:true})); };
        const issuerEl = byLabel('簽發方'); const secretEl = byLabel('金鑰');
        await log('C issuer/secret inputs: ' + Boolean(issuerEl) + '/' + Boolean(secretEl));
        if (issuerEl) setVal(issuerEl, 'Test');
        if (secretEl) setVal(secretEl, 'JBSWY3DPEHPK3PXP');
        await log('C input values: ' + (issuerEl && issuerEl.value) + '/' + (secretEl && secretEl.value));
        await wait(300);
        const ok = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '確定');
        if (ok) ok.click(); await wait(1200);
        const entries = [...document.querySelectorAll('.entry')].map(e => e.innerText.replace(/\s+/g, ' '));
        await log('C entries: ' + JSON.stringify(entries));
        await log('C DONE');
      })();
    "#);
    sleep(9);

    // Phase D: screen QR scan. The test harness shows the test QR at
    // viewer (1100,100) size 400, QR image 328px centered, so the QR
    // spans roughly x 1136..1464, y 136..464 on a 1600x900 screen.
    eval_phase(&app, r#"
      (async () => {
        const log = (m) => window.__TAURI_INTERNALS__.invoke('poc_log', {message: m});
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        document.getElementById('i-plus').click(); await wait(700);
        const scanBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('框選螢幕上的 QR 碼'));
        await log('D scan-btn: ' + Boolean(scanBtn));
        if (scanBtn) scanBtn.click();
      })();
    "#);
    sleep(4);
    if let Some(overlay) = app.get_webview_window("scan-overlay") {
        let _ = overlay.eval(r#"
          (async () => {
            const layer = document.getElementById('layer');
            const fire = (type, x, y) => layer.dispatchEvent(new MouseEvent(type, {bubbles:true, button:0, clientX:x, clientY:y}));
            fire('mousedown', 1120, 120);
            fire('mousemove', 1300, 300);
            fire('mouseup', 1480, 480);
          })();
        "#);
    } else {
        println!("[poc] D overlay missing");
    }
    sleep(4);
    eval_phase(&app, r#"
      (async () => {
        const log = (m) => window.__TAURI_INTERNALS__.invoke('poc_log', {message: m});
        const entries = [...document.querySelectorAll('.entry')].map(e => e.innerText.replace(/\s+/g, ' '));
        await log('D entries: ' + JSON.stringify(entries));
        // Phase E: backup download intercept + sync clock XHR.
        const blob = new Blob(['{"test":"backup"}'], {type:'application/octet-stream'});
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'authenticator.json';
        document.body.appendChild(a); a.click(); a.remove();
        await new Promise(r => setTimeout(r, 800));
        await log('E download-clicked');
        const date = await new Promise((resolve) => {
          const xhr = new XMLHttpRequest();
          xhr.open('HEAD', 'https://www.google.com/generate_204');
          xhr.onreadystatechange = () => { if (xhr.readyState === 4) resolve(xhr.getResponseHeader('date')); };
          xhr.send();
          setTimeout(() => resolve('timeout'), 8000);
        });
        await log('E sync-date: ' + date);
        await log('E DONE');
      })();
    "#);
    sleep(10);
    app.exit(0);
}
