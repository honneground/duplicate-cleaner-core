use crate::{
    analyzer::{AudioMetadata, FileAnalyzer},
    cache::HashCache,
    cleaner::{
        execute_cleanup, verify_cleanup_targets, CleanProgress, CleanupAction,
        VerifiedCleanupTargets,
    },
    config::{AndroidStorageMode, AppBrandConfig},
    installer,
    scanner::{
        scan_folders_cached, strip_verbatim_prefix, RootFolder, ScanOptions, ScanProgress,
        ScanReport, ScanSession,
    },
    updater,
};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
    },
};

struct CoreRuntime {
    brand: &'static AppBrandConfig,
    analyzer: Arc<dyn FileAnalyzer>,
}

static RUNTIME: OnceLock<CoreRuntime> = OnceLock::new();
/// Latest results. Only locked for the moment it takes to read or swap the `Arc`, never while
/// files are processed, so previews and the UI thread stay responsive during long operations.
static SESSION: Mutex<Option<Arc<ActiveSession>>> = Mutex::new(None);
/// Set while a scan or cleanup is running.
static BUSY: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);
static DONE: AtomicUsize = AtomicUsize::new(0);
static TOTAL: AtomicUsize = AtomicUsize::new(0);
static NEXT_ID: AtomicUsize = AtomicUsize::new(1);
static PHASE: Mutex<String> = Mutex::new(String::new());

fn rt() -> &'static CoreRuntime {
    RUNTIME
        .get()
        .expect("duplicate-cleaner-core runtime not initialized")
}

struct ActiveSession {
    scan: ScanSession,
    paths: HashMap<usize, PathBuf>,
}

impl ActiveSession {
    fn new(scan: ScanSession) -> Arc<Self> {
        let paths = scan
            .report
            .groups
            .iter()
            .flatten()
            .map(|item| (item.id, item.path.clone()))
            .collect();
        Arc::new(Self { scan, paths })
    }
}

fn lock_session() -> MutexGuard<'static, Option<Arc<ActiveSession>>> {
    SESSION.lock().unwrap_or_else(|e| e.into_inner())
}

fn current_session() -> Result<Arc<ActiveSession>, String> {
    lock_session()
        .clone()
        .ok_or_else(|| "Scan folders first".to_string())
}

fn session_path(id: usize) -> Result<PathBuf, String> {
    current_session()?
        .paths
        .get(&id)
        .cloned()
        .ok_or_else(|| "Unknown file".to_string())
}

/// Replace the results with a copy that no longer lists `removed`.
fn forget_in_session(removed: &HashSet<usize>) {
    let mut guard = lock_session();
    if let Some(active) = guard.as_ref() {
        let mut scan = active.scan.clone();
        scan.forget(removed);
        *guard = Some(ActiveSession::new(scan));
    }
}

/// Released on drop, so a failed or panicking operation can never leave the app stuck as busy.
struct BusyGuard;

impl BusyGuard {
    fn acquire() -> Result<Self, String> {
        BUSY.compare_exchange(false, true, SeqCst, SeqCst)
            .map(|_| BusyGuard)
            .map_err(|_| "Operation in progress".to_string())
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY.store(false, SeqCst);
    }
}

fn set_phase(label: &str) {
    if let Ok(mut p) = PHASE.lock() {
        *p = label.to_string();
    }
}

#[derive(Serialize)]
struct ProgressSnapshot {
    phase: String,
    done: usize,
    total: usize,
}

#[derive(Serialize)]
struct PlatformInfo {
    version: &'static str,
    os: &'static str,
    arch: &'static str,
    install_kind: &'static str,
    is_mobile: bool,
    supports_trash: bool,
    supports_folder_move: bool,
    supports_prune_empty: bool,
    supports_open_folder: bool,
    supports_native_picker: bool,
    can_self_install: bool,
    suggested_folders: Vec<String>,
}

#[derive(Serialize)]
struct DirEntryInfo {
    name: String,
    path: String,
}

#[derive(Serialize)]
struct DirectoryListing {
    current: String,
    parent: Option<String>,
    entries: Vec<DirEntryInfo>,
    image_count: usize,
}

#[tauri::command]
fn get_platform_info() -> PlatformInfo {
    let brand = rt().brand;
    let os = std::env::consts::OS;
    let is_mobile = cfg!(any(target_os = "android", target_os = "ios"));
    let is_android_saf =
        cfg!(target_os = "android") && brand.android_storage_mode == AndroidStorageMode::Saf;

    #[cfg(target_os = "android")]
    let suggested_folders = if is_android_saf {
        Vec::new()
    } else {
        brand
            .android_suggested_folders
            .iter()
            .copied()
            .filter(|p| std::path::Path::new(p).is_dir())
            .map(|p| p.to_string())
            .collect()
    };

    #[cfg(not(target_os = "android"))]
    let suggested_folders = Vec::new();

    PlatformInfo {
        version: brand.app_version,
        os,
        arch: updater::current_arch(),
        install_kind: updater::detect_install_kind(),
        is_mobile,
        supports_trash: cfg!(not(target_os = "ios")) && !is_android_saf,
        supports_folder_move: cfg!(not(target_os = "ios")),
        supports_prune_empty: cfg!(not(target_os = "ios")),
        supports_open_folder: cfg!(not(target_os = "ios")) && !is_android_saf,
        supports_native_picker: !is_mobile,
        can_self_install: installer::can_self_install(brand),
        suggested_folders,
    }
}

#[tauri::command(async)]
fn list_subdirectories(path: String) -> Result<DirectoryListing, String> {
    let analyzer = rt().analyzer.clone();
    let target = PathBuf::from(&path);
    if !target.is_dir() {
        return Err(format!("Folder unavailable: {path}"));
    }
    let current = strip_verbatim_prefix(&target);
    let parent = target
        .parent()
        .map(strip_verbatim_prefix)
        .filter(|p| p != &current);

    let mut entries = Vec::new();
    let mut item_count = 0usize;
    let reader = fs::read_dir(&target).map_err(|e| format!("Cannot read folder: {e}"))?;
    for item in reader.flatten() {
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        if file_type.is_file() {
            if analyzer.counts_in_directory_listing(&item.path()) {
                item_count += 1;
            }
            continue;
        }
        if !file_type.is_dir() {
            continue;
        }
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        entries.push(DirEntryInfo {
            name,
            path: strip_verbatim_prefix(&item.path()),
        });
    }
    entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    Ok(DirectoryListing {
        current,
        parent,
        entries,
        image_count: item_count,
    })
}

/// Dropped items may be files; only folders can be scanned.
#[tauri::command(async)]
fn filter_directories(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|path| Path::new(path).is_dir())
        .collect()
}

fn parse_hex_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let stripped = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if stripped.len() != 6 || !stripped.is_ascii() {
        return None;
    }
    let r = u8::from_str_radix(&stripped[0..2], 16).ok()?;
    let g = u8::from_str_radix(&stripped[2..4], 16).ok()?;
    let b = u8::from_str_radix(&stripped[4..6], 16).ok()?;
    Some((r, g, b))
}

#[cfg(any(target_os = "windows", test))]
fn rgb_to_colorref(rgb: (u8, u8, u8)) -> u32 {
    ((rgb.2 as u32) << 16) | ((rgb.1 as u32) << 8) | (rgb.0 as u32)
}

#[cfg(target_os = "windows")]
fn apply_windows_titlebar_colors(
    window: &tauri::WebviewWindow,
    caption_rgb: Option<(u8, u8, u8)>,
    text_rgb: Option<(u8, u8, u8)>,
) {
    use std::ffi::c_void;

    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    if let Ok(hwnd) = window.hwnd() {
        let raw_hwnd = hwnd.0 as *mut c_void;
        if let Some(rgb) = caption_rgb {
            let colorref = rgb_to_colorref(rgb);
            unsafe {
                let _ = DwmSetWindowAttribute(
                    raw_hwnd,
                    DWMWA_CAPTION_COLOR,
                    &colorref as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );
            }
        }
        if let Some(rgb) = text_rgb {
            let colorref = rgb_to_colorref(rgb);
            unsafe {
                let _ = DwmSetWindowAttribute(
                    raw_hwnd,
                    DWMWA_TEXT_COLOR,
                    &colorref as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );
            }
        }
    }
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
#[derive(Debug, PartialEq, Eq)]
struct CachedWindowTheme {
    mode: String,
    caption: Option<String>,
    text: Option<String>,
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
fn format_cached_theme(mode: &str, caption: Option<&str>, text: Option<&str>) -> String {
    let mut out = format!("mode={mode}\n");
    if let Some(c) = caption {
        out.push_str(&format!("caption={c}\n"));
    }
    if let Some(t) = text {
        out.push_str(&format!("text={t}\n"));
    }
    out
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
fn parse_cached_theme(content: &str) -> CachedWindowTheme {
    let mut mode = "system".to_string();
    let mut caption = None;
    let mut text = None;
    for line in content.lines() {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let v = v.trim();
        if v.is_empty() {
            continue;
        }
        match k.trim() {
            "mode" => mode = v.to_string(),
            "caption" => caption = Some(v.to_string()),
            "text" => text = Some(v.to_string()),
            _ => {}
        }
    }
    CachedWindowTheme {
        mode,
        caption,
        text,
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn cached_theme_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|d| d.join("theme.ini"))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn load_cached_window_theme(app: &tauri::AppHandle) -> Option<CachedWindowTheme> {
    let path = cached_theme_path(app)?;
    let content = fs::read_to_string(path).ok()?;
    Some(parse_cached_theme(&content))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn save_cached_window_theme(
    app: &tauri::AppHandle,
    mode: &str,
    caption: Option<&str>,
    text: Option<&str>,
) {
    if let Some(path) = cached_theme_path(app) {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(path, format_cached_theme(mode, caption, text));
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn apply_window_theme_inner(
    window: &tauri::WebviewWindow,
    mode: &str,
    caption_color: Option<&str>,
    text_color: Option<&str>,
) -> Result<(), String> {
    let theme = match mode {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    };
    window
        .set_theme(theme)
        .map_err(|e| format!("Could not update window theme: {e}"))?;

    let caption_rgb = caption_color.and_then(parse_hex_rgb);
    let text_rgb = text_color.and_then(parse_hex_rgb);
    if let Some((r, g, b)) = caption_rgb {
        let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
    }
    #[cfg(target_os = "windows")]
    apply_windows_titlebar_colors(window, caption_rgb, text_rgb);
    Ok(())
}

#[tauri::command]
fn set_window_theme(
    #[allow(unused_variables)] app: tauri::AppHandle,
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] mode: String,
    #[allow(unused_variables)] caption_color: Option<String>,
    #[allow(unused_variables)] text_color: Option<String>,
) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        apply_window_theme_inner(
            &window,
            mode.as_str(),
            caption_color.as_deref(),
            text_color.as_deref(),
        )?;
        save_cached_window_theme(
            &app,
            mode.as_str(),
            caption_color.as_deref(),
            text_color.as_deref(),
        );
    }
    Ok(())
}

#[tauri::command]
fn reveal_main_window(#[allow(unused_variables)] window: tauri::WebviewWindow) {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if !window.is_visible().unwrap_or(true) {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

#[tauri::command(async)]
fn install_self() -> Result<String, String> {
    installer::install_self(rt().brand)
}

#[tauri::command]
fn get_update_progress() -> updater::UpdateProgress {
    updater::get_update_progress()
}

#[tauri::command]
async fn start_desktop_update(
    #[allow(unused_variables)] app: tauri::AppHandle,
    #[allow(unused_variables)] tag: String,
) -> Result<updater::UpdateInstallResult, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let brand = rt().brand;
        tauri::async_runtime::spawn_blocking(move || {
            updater::download_and_apply_desktop_update(brand, app, tag)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Err("Desktop updater is not available on mobile".to_string())
    }
}

#[tauri::command(async)]
fn verify_downloaded_update(
    file_path: String,
    sums_text: String,
    sig_b64: String,
    asset_name: String,
    slug: Option<String>,
) -> Result<(), String> {
    let pubkey_b64 = match slug.as_deref() {
        None => rt().brand.update_public_key_b64,
        Some(s) if s == rt().brand.slug => rt().brand.update_public_key_b64,
        Some(s) => {
            crate::family::find_family_app(s)
                .ok_or_else(|| "Unknown app package".to_string())?
                .update_public_key_b64
        }
    };
    updater::verify_downloaded_file(
        pubkey_b64,
        std::path::Path::new(&file_path),
        sums_text.as_bytes(),
        &sig_b64,
        &asset_name,
    )
}

#[tauri::command]
fn get_installed_sister_apps() -> Vec<String> {
    crate::family::list_installed_family_slugs()
}

#[tauri::command(async)]
fn launch_sister_app(#[allow(unused_variables)] slug: String) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        crate::family::launch_installed_family_app(&slug)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Err("Use the Android app bridge to launch installed apps".to_string())
    }
}

#[tauri::command]
async fn install_sister_app(
    #[allow(unused_variables)] slug: String,
    #[allow(unused_variables)] tag: String,
) -> Result<updater::UpdateInstallResult, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            updater::download_and_install_sister_app(&slug, tag)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Err("Desktop installer is not available on mobile".to_string())
    }
}

#[tauri::command]
fn get_progress() -> ProgressSnapshot {
    let phase = PHASE.lock().map(|p| p.clone()).unwrap_or_default();
    ProgressSnapshot {
        phase,
        done: DONE.load(SeqCst),
        total: TOTAL.load(SeqCst),
    }
}

#[tauri::command]
fn cancel_operation() {
    CANCEL.store(true, SeqCst);
}

#[tauri::command(async)]
fn open_external_url(#[allow(unused_variables)] url: String) -> Result<(), String> {
    let allowed_prefix = rt().brand.repo_url_prefix();
    if !url.starts_with(&allowed_prefix) {
        return Err("Unsupported URL".to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        open::that(&url).map_err(|e| format!("Could not open URL: {e}"))
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Err("Opening external URLs is handled by the mobile bridge".to_string())
    }
}

#[tauri::command(async)]
fn open_containing_folder(#[allow(unused_variables)] path: String) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let cleaned = strip_verbatim_prefix(&PathBuf::from(&path));
        let p = PathBuf::from(cleaned);
        let target = if p.is_dir() {
            p
        } else {
            p.parent()
                .ok_or_else(|| "Folder unavailable".to_string())?
                .to_path_buf()
        };
        open::that(&target).map_err(|e| format!("Could not open folder: {e}"))
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Err("Opening folders externally is not supported on mobile".to_string())
    }
}

/// Thumbnails and previews decode whole images, so only a few run at once.
static DECODE_SLOTS: (Mutex<usize>, Condvar) = (Mutex::new(3), Condvar::new());

struct DecodeSlot;

impl DecodeSlot {
    fn acquire() -> Self {
        let mut free = DECODE_SLOTS.0.lock().unwrap_or_else(|e| e.into_inner());
        while *free == 0 {
            free = DECODE_SLOTS.1.wait(free).unwrap_or_else(|e| e.into_inner());
        }
        *free -= 1;
        DecodeSlot
    }
}

impl Drop for DecodeSlot {
    fn drop(&mut self) {
        *DECODE_SLOTS.0.lock().unwrap_or_else(|e| e.into_inner()) += 1;
        DECODE_SLOTS.1.notify_one();
    }
}

async fn with_file<T: Send + 'static>(
    id: usize,
    work: impl FnOnce(&dyn FileAnalyzer, &Path) -> anyhow::Result<T> + Send + 'static,
) -> Result<T, String> {
    let analyzer = rt().analyzer.clone();
    let path = session_path(id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _slot = DecodeSlot::acquire();
        work(analyzer.as_ref(), &path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_thumbnail(id: usize) -> Result<String, String> {
    with_file(id, |analyzer, path| analyzer.thumbnail(path, 160)).await
}

#[tauri::command]
async fn get_preview(id: usize) -> Result<String, String> {
    with_file(id, |analyzer, path| analyzer.preview(path, 1024, 1024)).await
}

#[tauri::command]
async fn get_audio_metadata(id: usize) -> Result<AudioMetadata, String> {
    with_file(id, |analyzer, path| analyzer.audio_metadata(path)).await
}

const MAX_STREAM_CHUNK: u64 = 2 * 1024 * 1024;

fn audio_mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("flac") => "audio/flac",
        Some("wav") => "audio/wav",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("ogg") | Some("oga") => "audio/ogg",
        Some("aif") | Some("aiff") => "audio/aiff",
        _ => "application/octet-stream",
    }
}

fn parse_byte_range(header: &str, total_len: u64) -> Option<(u64, u64)> {
    let raw = header.trim().strip_prefix("bytes=")?;
    let (start_s, end_s) = raw.split_once('-')?;
    if total_len == 0 {
        return None;
    }
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, (start + MAX_STREAM_CHUNK - 1).min(total_len - 1)));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let requested = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?
    };
    if requested < start {
        return None;
    }
    // Answering with less than was asked for is valid; the player then requests the rest.
    Some((
        start,
        requested
            .min(total_len - 1)
            .min(start.saturating_add(MAX_STREAM_CHUNK - 1)),
    ))
}

fn handle_dcmedia_request(
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{header, Response, StatusCode};

    let not_found = || {
        Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Vec::new())
            .unwrap()
    };

    let path_str = request.uri().path();
    let Some(id_str) = path_str.strip_prefix("/track/") else {
        return not_found();
    };
    let Ok(id) = id_str.parse::<usize>() else {
        return not_found();
    };
    let Ok(file_path) = session_path(id) else {
        return not_found();
    };

    let Ok(mut file) = fs::File::open(&file_path) else {
        return not_found();
    };
    let Ok(meta) = file.metadata() else {
        return not_found();
    };
    let total_len = meta.len();
    let mime = audio_mime_for_path(&file_path);

    let range_hdr = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());

    if let Some(hdr) = range_hdr {
        let Some((start, end)) = parse_byte_range(hdr, total_len) else {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Vec::new())
                .unwrap();
        };
        let length = (end - start) + 1;
        let mut buf = vec![0u8; length as usize];
        if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut buf).is_err() {
            return not_found();
        }
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total_len}"))
            .header(header::CONTENT_LENGTH, length.to_string())
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(buf)
            .unwrap();
    }

    let read_len = total_len.min(MAX_STREAM_CHUNK);
    let mut buf = vec![0u8; read_len as usize];
    if file.read_exact(&mut buf).is_err() {
        return not_found();
    }
    let status = if read_len < total_len {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, read_len.to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    if read_len < total_len {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes 0-{}/{total_len}", read_len - 1),
        );
    }
    builder.body(buf).unwrap()
}

#[tauri::command]
async fn start_scan(
    app: tauri::AppHandle,
    roots: Vec<RootFolder>,
    options: Option<ScanOptions>,
) -> Result<ScanReport, String> {
    let runtime = rt();
    let analyzer = runtime.analyzer.clone();
    let brand = runtime.brand;
    tauri::async_runtime::spawn_blocking(move || {
        let _busy = BusyGuard::acquire()?;
        CANCEL.store(false, SeqCst);
        DONE.store(0, SeqCst);
        TOTAL.store(0, SeqCst);
        set_phase(brand.finding_phase_label);

        let progress = ScanProgress {
            cancel: &CANCEL,
            done: &DONE,
            total: &TOTAL,
            phase: &PHASE,
            next_id: &NEXT_ID,
            finding_label: brand.finding_phase_label,
            analyzing_label: brand.analyzing_phase_label,
        };
        let opts = options.unwrap_or_default();
        let cache = {
            use tauri::Manager;
            app.path().app_cache_dir().ok().map(|dir| {
                HashCache::load(dir.join("scan-fingerprints.tsv"), brand.app_version)
            })
        };
        let result = scan_folders_cached(
            roots,
            &opts,
            analyzer.as_ref(),
            &progress,
            cache.as_ref(),
        );
        // Also saved after a cancelled scan, so the next one continues where it stopped.
        if let Some(cache) = &cache {
            let _ = cache.save();
        }
        // On failure the previous results stay valid, matching what the UI still shows.
        let session = result.map_err(|e| e.to_string())?;
        let report = session.report.clone();
        *lock_session() = Some(ActiveSession::new(session));
        Ok(report)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn prepare_mobile_cleanup(ids: HashSet<usize>) -> Result<VerifiedCleanupTargets, String> {
    let analyzer = rt().analyzer.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _busy = BusyGuard::acquire()?;
        let session = current_session()?;

        CANCEL.store(false, SeqCst);
        DONE.store(0, SeqCst);
        TOTAL.store(ids.len(), SeqCst);
        set_phase("Verifying matches");

        let progress = CleanProgress {
            cancel: &CANCEL,
            done: &DONE,
            total: &TOTAL,
            phase: &PHASE,
        };
        verify_cleanup_targets(&session.scan, ids, analyzer.as_ref(), &progress)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn clear_scan_session() {
    if !BUSY.load(SeqCst) {
        *lock_session() = None;
    }
}

/// Used after the Android media store removed files on its own.
#[tauri::command(async)]
fn forget_files(ids: HashSet<usize>) {
    forget_in_session(&ids);
}

#[tauri::command]
async fn run_cleanup(
    ids: HashSet<usize>,
    action: CleanupAction,
    prune_empty: bool,
) -> Result<ScanReport, String> {
    let analyzer = rt().analyzer.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _busy = BusyGuard::acquire()?;
        let session = current_session()?;

        CANCEL.store(false, SeqCst);
        DONE.store(0, SeqCst);
        TOTAL.store(ids.len(), SeqCst);
        set_phase("Removing duplicates");

        let progress = CleanProgress {
            cancel: &CANCEL,
            done: &DONE,
            total: &TOTAL,
            phase: &PHASE,
        };
        let report = execute_cleanup(
            &session.scan,
            ids,
            action,
            prune_empty,
            analyzer.as_ref(),
            &progress,
        )
        .map_err(|e| e.to_string())?;
        forget_in_session(&report.removed.iter().copied().collect());
        Ok(report)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn run_app(
    brand: &'static AppBrandConfig,
    analyzer: Arc<dyn FileAnalyzer>,
    context: tauri::Context,
) {
    let _ = RUNTIME.set(CoreRuntime { brand, analyzer });

    let builder = tauri::Builder::default();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_dialog::init());

    builder
        .register_asynchronous_uri_scheme_protocol("dcmedia", |_ctx, request, responder| {
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(handle_dcmedia_request(request));
            });
        })
        .setup(|_app| {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                use tauri::Manager;
                let brand = rt().brand;
                if let Some(win) = _app.get_webview_window("main") {
                    if let Some(cached) = load_cached_window_theme(_app.handle()) {
                        let _ = apply_window_theme_inner(
                            &win,
                            cached.mode.as_str(),
                            cached.caption.as_deref(),
                            cached.text.as_deref(),
                        );
                    } else {
                        let is_dark = matches!(win.theme(), Ok(tauri::Theme::Dark));
                        let (bg, fg) = if is_dark {
                            (brand.default_dark_bg, brand.default_dark_fg)
                        } else {
                            (brand.default_light_bg, brand.default_light_fg)
                        };
                        let _ = apply_window_theme_inner(&win, "system", Some(bg), Some(fg));
                    }

                    let fallback_win = win.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(2));
                        if !fallback_win.is_visible().unwrap_or(true) {
                            let _ = fallback_win.show();
                        }
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_platform_info,
            list_subdirectories,
            filter_directories,
            install_self,
            get_update_progress,
            start_desktop_update,
            verify_downloaded_update,
            get_installed_sister_apps,
            launch_sister_app,
            install_sister_app,
            open_external_url,
            open_containing_folder,
            set_window_theme,
            reveal_main_window,
            get_progress,
            cancel_operation,
            get_thumbnail,
            get_preview,
            get_audio_metadata,
            start_scan,
            prepare_mobile_cleanup,
            clear_scan_session,
            forget_files,
            run_cleanup
        ])
        .run(context)
        .unwrap_or_else(|e| panic!("Could not start {}: {e}", brand.app_name));
}

#[cfg(test)]
mod theme_tests {
    use super::{
        format_cached_theme, parse_cached_theme, parse_hex_rgb, rgb_to_colorref, CachedWindowTheme,
    };

    #[test]
    fn parses_hex_and_converts_to_win32_colorref() {
        assert_eq!(parse_hex_rgb("#F7F2FA"), Some((0xF7, 0xF2, 0xFA)));
        assert_eq!(parse_hex_rgb("141218"), Some((0x14, 0x12, 0x18)));
        assert_eq!(parse_hex_rgb("#12345"), None);
        assert_eq!(rgb_to_colorref((0xF7, 0xF2, 0xFA)), 0x00FAF2F7);
    }

    #[test]
    fn cached_theme_roundtrips() {
        let serialized = format_cached_theme("dark", Some("#141218"), Some("#E6E0E9"));
        assert_eq!(
            parse_cached_theme(&serialized),
            CachedWindowTheme {
                mode: "dark".to_string(),
                caption: Some("#141218".to_string()),
                text: Some("#E6E0E9".to_string()),
            }
        );
    }

    #[test]
    fn parses_http_byte_ranges() {
        assert_eq!(super::parse_byte_range("bytes=0-1023", 10_000), Some((0, 1023)));
        assert_eq!(super::parse_byte_range("bytes=1024-", 2000), Some((1024, 1999)));
        assert_eq!(
            super::parse_byte_range("bytes=0-", 10 * 1024 * 1024),
            Some((0, super::MAX_STREAM_CHUNK - 1))
        );
        assert_eq!(super::parse_byte_range("bytes=-100", 500), Some((400, 499)));
        assert_eq!(super::parse_byte_range("bytes=500-", 500), None);
        assert_eq!(super::parse_byte_range("invalid", 500), None);
    }
}

#[cfg(test)]
mod session_tests {
    use super::*;

    #[test]
    fn byte_ranges_are_capped_and_validated() {
        let big = 10 * MAX_STREAM_CHUNK;
        assert_eq!(parse_byte_range("bytes=0-", big), Some((0, MAX_STREAM_CHUNK - 1)));
        assert_eq!(
            parse_byte_range(&format!("bytes=5-{}", big - 1), big),
            Some((5, 5 + MAX_STREAM_CHUNK - 1))
        );
        assert_eq!(parse_byte_range("bytes=2-4", 100), Some((2, 4)));
        assert_eq!(parse_byte_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_byte_range("bytes=100-", 100), None);
        assert_eq!(parse_byte_range("bytes=9-3", 100), None);
    }

    #[test]
    fn busy_flag_is_released_even_after_a_panic() {
        let result = std::panic::catch_unwind(|| {
            let _busy = BusyGuard::acquire().unwrap();
            assert!(BusyGuard::acquire().is_err());
            panic!("simulated failure");
        });
        assert!(result.is_err());
        assert!(BusyGuard::acquire().is_ok());
    }
}
