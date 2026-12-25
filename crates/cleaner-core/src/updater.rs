use crate::config::AppBrandConfig;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::{
    atomic::{AtomicU64, Ordering::SeqCst},
    Mutex,
};

static UPDATE_DONE: AtomicU64 = AtomicU64::new(0);
static UPDATE_TOTAL: AtomicU64 = AtomicU64::new(0);
static UPDATE_PHASE: Mutex<String> = Mutex::new(String::new());

#[derive(Serialize, Clone)]
pub struct UpdateProgress {
    pub phase: String,
    pub done: u64,
    pub total: u64,
}

#[derive(Serialize, Clone)]
pub struct UpdateInstallResult {
    pub status: String,
    pub message: String,
    pub file_path: Option<String>,
    pub command: Option<String>,
}

fn set_update_progress(phase: &str, done: u64, total: u64) {
    if let Ok(mut p) = UPDATE_PHASE.lock() {
        *p = phase.to_string();
    }
    UPDATE_DONE.store(done, SeqCst);
    UPDATE_TOTAL.store(total, SeqCst);
}

pub fn get_update_progress() -> UpdateProgress {
    let phase = UPDATE_PHASE.lock().map(|p| p.clone()).unwrap_or_default();
    UpdateProgress {
        phase,
        done: UPDATE_DONE.load(SeqCst),
        total: UPDATE_TOTAL.load(SeqCst),
    }
}

pub fn current_arch() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        ""
    }
}

pub fn detect_install_kind() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                if dir.join("uninstall.exe").is_file() {
                    return "windows_nsis";
                }
            }
        }
        return "windows_portable";
    }
    #[cfg(target_os = "macos")]
    {
        return "macos_dmg";
    }
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("APPIMAGE").is_some() {
            return "linux_appimage";
        }
        return "linux_deb";
    }
    #[cfg(target_os = "android")]
    {
        return "android_apk";
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "linux",
        target_os = "android"
    )))]
    {
        "unknown"
    }
}

pub fn validate_tag(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Missing release version tag".to_string());
    }
    let normalized = if trimmed.starts_with('v') {
        trimmed.to_string()
    } else {
        format!("v{trimmed}")
    };
    let rest = &normalized[1..];
    let (core, pre) = match rest.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (rest, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(format!("Invalid release tag format: {trimmed}"));
    }
    if let Some(pre_part) = pre {
        if pre_part.is_empty()
            || !pre_part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return Err(format!("Invalid prerelease tag format: {trimmed}"));
        }
    }
    Ok(normalized)
}

pub fn expected_asset_name(
    slug: &str,
    os: &str,
    arch: &str,
    install_kind: &str,
    tag: &str,
) -> Result<String, String> {
    let clean_tag = validate_tag(tag)?;
    match (os, arch, install_kind) {
        ("windows", "x64", "windows_nsis") => {
            Ok(format!("{slug}-{clean_tag}-windows-x64-setup.exe"))
        }
        ("windows", "x64", "windows_portable") => {
            Ok(format!("{slug}-{clean_tag}-windows-x64-portable.exe"))
        }
        ("windows", "arm64", "windows_nsis") => {
            Ok(format!("{slug}-{clean_tag}-windows-arm64-setup.exe"))
        }
        ("windows", "arm64", "windows_portable") => {
            Ok(format!("{slug}-{clean_tag}-windows-arm64-portable.exe"))
        }
        ("macos", "arm64", "macos_dmg") => Ok(format!("{slug}-{clean_tag}-macos-arm64.dmg")),
        ("linux", "x64", "linux_appimage") => Ok(format!("{slug}-{clean_tag}-linux-x64.AppImage")),
        ("linux", "x64", "linux_deb") => Ok(format!("{slug}-{clean_tag}-linux-x64.deb")),
        ("linux", "arm64", "linux_appimage") => {
            Ok(format!("{slug}-{clean_tag}-linux-arm64.AppImage"))
        }
        ("linux", "arm64", "linux_deb") => Ok(format!("{slug}-{clean_tag}-linux-arm64.deb")),
        ("android", "arm64", "android_apk") => Ok(format!("{slug}-{clean_tag}-android-arm64.apk")),
        ("android", "x64", "android_apk") => Ok(format!("{slug}-{clean_tag}-android-x64.apk")),
        _ => Err(format!(
            "No automatic update package configured for {os}/{arch} ({install_kind})"
        )),
    }
}

pub fn verify_sums_signature(
    sums_bytes: &[u8],
    sig_b64: &str,
    pubkey_b64: &str,
) -> Result<(), String> {
    let pub_bytes = BASE64
        .decode(pubkey_b64.trim())
        .map_err(|_| "Embedded update public key is invalid".to_string())?;
    let pub_arr: [u8; 32] = pub_bytes
        .try_into()
        .map_err(|_| "Embedded update public key has invalid length".to_string())?;
    let verifying_key = VerifyingKey::from_bytes(&pub_arr)
        .map_err(|_| "Embedded update public key could not be parsed".to_string())?;

    let sig_bytes = BASE64
        .decode(sig_b64.trim())
        .map_err(|_| "Update signature is not valid base64".to_string())?;
    let signature = Signature::from_slice(&sig_bytes)
        .map_err(|_| "Update signature has invalid length".to_string())?;

    verifying_key
        .verify_strict(sums_bytes, &signature)
        .map_err(|_| "Update signature verification failed".to_string())
}

pub fn lookup_expected_sha256(sums_text: &str, asset_name: &str) -> Result<String, String> {
    for raw_line in sums_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((hash, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let filename = rest.trim().trim_start_matches('*');
        if filename == asset_name {
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(format!("Malformed SHA-256 entry for {asset_name}"));
            }
            return Ok(hash.to_ascii_lowercase());
        }
    }
    Err(format!("Checksum for {asset_name} not found in SHA256SUMS.txt"))
}

pub fn compute_file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("Could not read downloaded file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Could not hash downloaded file: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

pub fn verify_downloaded_file(
    pubkey_b64: &str,
    file_path: &Path,
    sums_bytes: &[u8],
    sig_b64: &str,
    asset_name: &str,
) -> Result<(), String> {
    let result = (|| {
        verify_sums_signature(sums_bytes, sig_b64, pubkey_b64)?;
        let sums_text = std::str::from_utf8(sums_bytes)
            .map_err(|_| "SHA256SUMS.txt is not valid UTF-8".to_string())?;
        let expected = lookup_expected_sha256(sums_text, asset_name)?;
        let actual = compute_file_sha256_hex(file_path)?;
        if actual != expected {
            return Err("Downloaded update failed SHA-256 integrity check".to_string());
        }
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(file_path);
    }
    result
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn build_http_client(user_agent_slug: &str) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .user_agent(format!("{user_agent_slug}-updater"))
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|e| format!("Could not initialize HTTP client: {e}"))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn download_bytes(client: &reqwest::blocking::Client, url: &str) -> Result<Vec<u8>, String> {
    let resp = client
        .get(url)
        .send()
        .map_err(|e| format!("Download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Server returned HTTP {} for update metadata", resp.status()));
    }
    resp.bytes()
        .map(|b| b.to_vec())
        .map_err(|e| format!("Could not read update metadata: {e}"))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn download_to_file_with_progress(
    client: &reqwest::blocking::Client,
    url: &str,
    dest: &Path,
) -> Result<(), String> {
    use std::io::Write;

    let mut resp = client
        .get(url)
        .send()
        .map_err(|e| format!("Download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Server returned HTTP {} while downloading update",
            resp.status()
        ));
    }
    let total = resp.content_length().unwrap_or(0);
    set_update_progress("Downloading update", 0, total);

    let mut file = File::create(dest).map_err(|e| format!("Could not create temp file: {e}"))?;
    let mut buf = [0u8; 64 * 1024];
    let mut done = 0u64;
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| format!("Download interrupted: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("Could not write downloaded file: {e}"))?;
        done += n as u64;
        set_update_progress("Downloading update", done, total);
    }
    file.flush()
        .map_err(|e| format!("Could not flush downloaded file: {e}"))?;
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn schedule_exit(app: tauri::AppHandle, delay_ms: u64) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        app.exit(0);
    });
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn download_and_apply_desktop_update(
    brand: &AppBrandConfig,
    app: tauri::AppHandle,
    tag: String,
) -> Result<UpdateInstallResult, String> {
    let clean_tag = validate_tag(&tag)?;
    let os = std::env::consts::OS;
    let arch = current_arch();
    let install_kind = detect_install_kind();
    let asset_name = expected_asset_name(brand.slug, os, arch, install_kind, &clean_tag)?;

    set_update_progress("Preparing update", 0, 0);
    let client = build_http_client(brand.slug)?;
    let base = format!("{}/{clean_tag}", brand.releases_download_base());
    let sums_url = format!("{base}/SHA256SUMS.txt");
    let sig_url = format!("{base}/SHA256SUMS.txt.sig");
    let asset_url = format!("{base}/{asset_name}");

    let sums_bytes = download_bytes(&client, &sums_url)?;
    let sig_bytes = download_bytes(&client, &sig_url)?;
    let sig_b64 = std::str::from_utf8(&sig_bytes)
        .map_err(|_| "Update signature file is not valid UTF-8".to_string())?
        .trim()
        .to_string();

    verify_sums_signature(&sums_bytes, &sig_b64, brand.update_public_key_b64)?;

    let temp_dir = std::env::temp_dir().join(format!("{}-update", brand.slug));
    fs::create_dir_all(&temp_dir).map_err(|e| format!("Could not create temp directory: {e}"))?;
    let download_path = temp_dir.join(&asset_name);
    let _ = fs::remove_file(&download_path);

    if let Err(err) = download_to_file_with_progress(&client, &asset_url, &download_path) {
        let _ = fs::remove_file(&download_path);
        return Err(err);
    }

    set_update_progress("Verifying signature", 0, 0);
    verify_downloaded_file(
        brand.update_public_key_b64,
        &download_path,
        &sums_bytes,
        &sig_b64,
        &asset_name,
    )?;

    set_update_progress("Installing update", 0, 0);
    apply_verified_desktop_package(brand, app, &clean_tag, install_kind, &download_path)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn download_and_install_sister_app(
    slug: &str,
    tag: String,
) -> Result<UpdateInstallResult, String> {
    let info = crate::family::find_family_app(slug)
        .ok_or_else(|| "Unknown sister app".to_string())?;
    let clean_tag = validate_tag(&tag)?;
    let os = std::env::consts::OS;
    let arch = current_arch();
    let install_kind = detect_install_kind();
    let asset_name = expected_asset_name(info.slug, os, arch, install_kind, &clean_tag)?;

    set_update_progress("Preparing download", 0, 0);
    let client = build_http_client(info.slug)?;
    let base = format!("https://github.com/{}/releases/download/{clean_tag}", info.repo_slug);
    let sums_url = format!("{base}/SHA256SUMS.txt");
    let sig_url = format!("{base}/SHA256SUMS.txt.sig");
    let asset_url = format!("{base}/{asset_name}");

    let sums_bytes = download_bytes(&client, &sums_url)?;
    let sig_bytes = download_bytes(&client, &sig_url)?;
    let sig_b64 = std::str::from_utf8(&sig_bytes)
        .map_err(|_| "Update signature file is not valid UTF-8".to_string())?
        .trim()
        .to_string();

    verify_sums_signature(&sums_bytes, &sig_b64, info.update_public_key_b64)?;

    let temp_dir = std::env::temp_dir().join(format!("{}-install", info.slug));
    fs::create_dir_all(&temp_dir).map_err(|e| format!("Could not create temp directory: {e}"))?;
    let download_path = temp_dir.join(&asset_name);
    let _ = fs::remove_file(&download_path);

    if let Err(err) = download_to_file_with_progress(&client, &asset_url, &download_path) {
        let _ = fs::remove_file(&download_path);
        return Err(err);
    }

    set_update_progress("Verifying signature", 0, 0);
    verify_downloaded_file(
        info.update_public_key_b64,
        &download_path,
        &sums_bytes,
        &sig_b64,
        &asset_name,
    )?;

    set_update_progress("Installing app", 0, 0);
    install_verified_sister_package(info, &clean_tag, install_kind, &download_path)
}

#[cfg(target_os = "windows")]
fn install_verified_sister_package(
    info: &crate::family::FamilyAppInfo,
    clean_tag: &str,
    install_kind: &str,
    download_path: &Path,
) -> Result<UpdateInstallResult, String> {
    use std::process::Command;

    if install_kind == "windows_nsis" {
        Command::new(download_path)
            .spawn()
            .map_err(|e| format!("Could not launch installer: {e}"))?;
        return Ok(UpdateInstallResult {
            status: "launched_installer".to_string(),
            message: format!(
                "{} installer launched. Follow the prompt to finish installing.",
                info.app_name
            ),
            file_path: Some(download_path.to_string_lossy().into_owned()),
            command: None,
        });
    }

    let install_dir = crate::installer::install_windows_portable_binary(
        info.app_name,
        info.slug,
        clean_tag.trim_start_matches('v'),
        info.windows_uninstall_key_name,
        download_path,
    )?;
    let _ = fs::remove_file(download_path);
    Ok(UpdateInstallResult {
        status: "installed".to_string(),
        message: format!("{} installed.", info.app_name),
        file_path: Some(install_dir),
        command: None,
    })
}

#[cfg(target_os = "macos")]
fn install_verified_sister_package(
    info: &crate::family::FamilyAppInfo,
    _clean_tag: &str,
    _install_kind: &str,
    download_path: &Path,
) -> Result<UpdateInstallResult, String> {
    use std::process::Command;

    let system_apps = std::path::PathBuf::from("/Applications");
    let target_dir = if system_apps.is_dir()
        && fs::metadata(&system_apps)
            .map(|m| !m.permissions().readonly())
            .unwrap_or(false)
    {
        let probe = system_apps.join(format!(".dc-write-probe-{}", std::process::id()));
        if fs::write(&probe, b"").is_ok() {
            let _ = fs::remove_file(&probe);
            system_apps
        } else {
            let home_apps = std::env::var_os("HOME")
                .map(|h| std::path::PathBuf::from(h).join("Applications"))
                .ok_or_else(|| "Applications folder is unavailable".to_string())?;
            fs::create_dir_all(&home_apps)
                .map_err(|e| format!("Could not create ~/Applications: {e}"))?;
            home_apps
        }
    } else {
        let home_apps = std::env::var_os("HOME")
            .map(|h| std::path::PathBuf::from(h).join("Applications"))
            .ok_or_else(|| "Applications folder is unavailable".to_string())?;
        fs::create_dir_all(&home_apps)
            .map_err(|e| format!("Could not create ~/Applications: {e}"))?;
        home_apps
    };

    let dest_app = target_dir.join(format!("{}.app", info.app_name));
    let staged_app = target_dir.join(format!("{}.app.new", info.app_name));
    let mount_dir = std::env::temp_dir().join(format!("dc-install-mnt-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staged_app);
    let _ = fs::remove_dir_all(&mount_dir);
    fs::create_dir_all(&mount_dir).map_err(|e| format!("Could not create mount point: {e}"))?;

    let status = Command::new("hdiutil")
        .args([
            "attach",
            &download_path.to_string_lossy(),
            "-nobrowse",
            "-readonly",
            "-mountpoint",
            &mount_dir.to_string_lossy(),
        ])
        .status()
        .map_err(|e| format!("Could not mount DMG: {e}"))?;
    if !status.success() {
        let _ = fs::remove_dir_all(&mount_dir);
        return Err("Could not mount downloaded DMG".to_string());
    }

    let mounted_app = mount_dir.join(format!("{}.app", info.app_name));
    let copy_res = Command::new("ditto")
        .args([
            &mounted_app.to_string_lossy().into_owned(),
            &staged_app.to_string_lossy().into_owned(),
        ])
        .status();

    let _ = Command::new("hdiutil")
        .args(["detach", &mount_dir.to_string_lossy(), "-quiet"])
        .status();
    let _ = fs::remove_dir_all(&mount_dir);
    let _ = fs::remove_file(download_path);

    let copy_status = copy_res.map_err(|e| format!("Could not copy app bundle: {e}"))?;
    if !copy_status.success() {
        let _ = fs::remove_dir_all(&staged_app);
        return Err("Could not copy app into Applications (check permissions)".to_string());
    }
    let _ = Command::new("xattr")
        .args(["-cr", &staged_app.to_string_lossy()])
        .status();
    if dest_app.exists() {
        let _ = fs::remove_dir_all(&dest_app);
    }
    fs::rename(&staged_app, &dest_app)
        .map_err(|e| format!("Could not finalize app installation: {e}"))?;

    Ok(UpdateInstallResult {
        status: "installed".to_string(),
        message: format!("{} installed to {}.", info.app_name, dest_app.display()),
        file_path: Some(dest_app.to_string_lossy().into_owned()),
        command: None,
    })
}

#[cfg(target_os = "linux")]
fn install_verified_sister_package(
    info: &crate::family::FamilyAppInfo,
    _clean_tag: &str,
    install_kind: &str,
    download_path: &Path,
) -> Result<UpdateInstallResult, String> {
    if install_kind == "linux_appimage" {
        let path_str = crate::installer::install_linux_appimage_binary(
            info.app_name,
            info.slug,
            info.desktop_comment,
            info.desktop_categories,
            None,
            download_path,
        )?;
        let _ = fs::remove_file(download_path);
        return Ok(UpdateInstallResult {
            status: "installed".to_string(),
            message: format!("{} installed.", info.app_name),
            file_path: Some(path_str),
            command: None,
        });
    }

    let file_name = download_path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let target_dir = std::env::var_os("HOME")
        .map(|h| std::path::PathBuf::from(h).join("Downloads"))
        .filter(|d| d.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    let final_path = target_dir.join(&file_name);
    if final_path != download_path {
        if fs::rename(download_path, &final_path).is_err() {
            fs::copy(download_path, &final_path)
                .map_err(|e| format!("Could not save verified .deb: {e}"))?;
            let _ = fs::remove_file(download_path);
        }
    }
    let path_str = final_path.to_string_lossy().into_owned();
    Ok(UpdateInstallResult {
        status: "downloaded_manual".to_string(),
        message: "Verified .deb package downloaded. Install it with apt:".to_string(),
        file_path: Some(path_str.clone()),
        command: Some(format!("sudo apt install \"{path_str}\"")),
    })
}

/// Waits for the running app to exit, swaps the executable, and starts it again. The registered
/// version is only updated once the swap succeeded; if it never does, the old version restarts.
#[cfg(target_os = "windows")]
const WINDOWS_SWAP_SCRIPT: &str = "@echo off\r\n\
setlocal DisableDelayedExpansion\r\n\
for /l %%i in (1,1,20) do (\r\n\
  ping 127.0.0.1 -n 2 > nul\r\n\
  move /y \"%DC_SRC%\" \"%DC_DST%\" > nul 2>&1\r\n\
  if not errorlevel 1 goto swapped\r\n\
)\r\n\
goto restart\r\n\
:swapped\r\n\
if defined DC_KEY reg add \"%DC_KEY%\" /v DisplayVersion /t REG_SZ /d \"%DC_VERSION%\" /f > nul 2>&1\r\n\
:restart\r\n\
start \"\" \"%DC_DST%\"\r\n\
del /f /q \"%~f0\" > nul 2>&1\r\n";

#[cfg(target_os = "windows")]
fn apply_verified_desktop_package(
    brand: &AppBrandConfig,
    app: tauri::AppHandle,
    clean_tag: &str,
    install_kind: &str,
    download_path: &Path,
) -> Result<UpdateInstallResult, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    if install_kind == "windows_nsis" {
        Command::new(download_path)
            .spawn()
            .map_err(|e| format!("Could not launch installer: {e}"))?;
        schedule_exit(app, 400);
        return Ok(UpdateInstallResult {
            status: "launched_installer".to_string(),
            message: "Installer launched. Follow the prompt to finish updating.".to_string(),
            file_path: Some(download_path.to_string_lossy().into_owned()),
            command: None,
        });
    }

    let current_exe =
        std::env::current_exe().map_err(|e| format!("Could not locate current executable: {e}"))?;
    let pid = std::process::id();
    let staged_exe = current_exe
        .parent()
        .map(|d| d.join(format!("{}.update.exe", brand.slug)))
        .filter(|p| fs::copy(download_path, p).is_ok())
        .unwrap_or_else(|| download_path.to_path_buf());
    if staged_exe != download_path {
        let _ = fs::remove_file(download_path);
    }

    let uninstall_key = format!(
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\{}",
        brand.windows_uninstall_key_name
    );
    let key_exists = Command::new("reg")
        .args(["query", &uninstall_key])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let script_path = std::env::temp_dir().join(format!("dc-update-{pid}.cmd"));
    fs::write(&script_path, WINDOWS_SWAP_SCRIPT)
        .map_err(|e| format!("Could not write updater script: {e}"))?;

    // Paths travel through the environment (UTF-16), never through the script text, so install
    // folders with non-ASCII characters, `%` or `&` work on every console code page.
    let mut updater = Command::new("cmd.exe");
    updater
        .arg("/C")
        .arg(&script_path)
        .env("DC_SRC", &staged_exe)
        .env("DC_DST", &current_exe)
        .creation_flags(CREATE_NO_WINDOW);
    if key_exists {
        updater
            .env("DC_KEY", &uninstall_key)
            .env("DC_VERSION", clean_tag.trim_start_matches('v'));
    } else {
        updater.env_remove("DC_KEY");
    }
    updater
        .spawn()
        .map_err(|e| format!("Could not start updater script: {e}"))?;

    schedule_exit(app, 250);
    Ok(UpdateInstallResult {
        status: "restarting".to_string(),
        message: "Verified update installed. Restarting app…".to_string(),
        file_path: None,
        command: None,
    })
}

#[cfg(target_os = "macos")]
fn apply_verified_desktop_package(
    brand: &AppBrandConfig,
    app: tauri::AppHandle,
    _clean_tag: &str,
    _install_kind: &str,
    download_path: &Path,
) -> Result<UpdateInstallResult, String> {
    use std::process::Command;

    let current_exe =
        std::env::current_exe().map_err(|e| format!("Could not locate current executable: {e}"))?;
    let target_app = current_exe
        .ancestors()
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
        .map(Path::to_path_buf)
        .ok_or_else(|| "Could not locate enclosing .app bundle".to_string())?;
    let parent_dir = target_app
        .parent()
        .ok_or_else(|| "Could not locate Applications folder".to_string())?;
    let staged_app = parent_dir.join(format!("{}.app.new", brand.app_name));
    let mount_dir = std::env::temp_dir().join(format!("dc-update-mnt-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staged_app);
    let _ = fs::remove_dir_all(&mount_dir);
    fs::create_dir_all(&mount_dir).map_err(|e| format!("Could not create mount point: {e}"))?;

    let status = Command::new("hdiutil")
        .args([
            "attach",
            &download_path.to_string_lossy(),
            "-nobrowse",
            "-readonly",
            "-mountpoint",
            &mount_dir.to_string_lossy(),
        ])
        .status()
        .map_err(|e| format!("Could not mount update DMG: {e}"))?;
    if !status.success() {
        let _ = fs::remove_dir_all(&mount_dir);
        return Err("Could not mount downloaded DMG".to_string());
    }

    let mounted_app = mount_dir.join(format!("{}.app", brand.app_name));
    let copy_res = Command::new("ditto")
        .args([
            &mounted_app.to_string_lossy().into_owned(),
            &staged_app.to_string_lossy().into_owned(),
        ])
        .status();

    let _ = Command::new("hdiutil")
        .args(["detach", &mount_dir.to_string_lossy(), "-quiet"])
        .status();
    let _ = fs::remove_dir_all(&mount_dir);
    let _ = fs::remove_file(download_path);

    let copy_status = copy_res.map_err(|e| format!("Could not copy updated app: {e}"))?;
    if !copy_status.success() {
        let _ = fs::remove_dir_all(&staged_app);
        return Err("Could not copy updated app into Applications (check permissions)".to_string());
    }
    let _ = Command::new("xattr")
        .args(["-cr", &staged_app.to_string_lossy()])
        .status();

    let pid = std::process::id();
    let script = "sleep 1; while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; rm -rf \"$2\" && mv \"$3\" \"$2\" && open -n \"$2\"";
    Command::new("sh")
        .args([
            "-c",
            script,
            "dc-update",
            &pid.to_string(),
            &target_app.to_string_lossy(),
            &staged_app.to_string_lossy(),
        ])
        .spawn()
        .map_err(|e| format!("Could not start macOS updater helper: {e}"))?;

    schedule_exit(app, 250);
    Ok(UpdateInstallResult {
        status: "restarting".to_string(),
        message: "Verified update installed. Restarting app…".to_string(),
        file_path: None,
        command: None,
    })
}

#[cfg(target_os = "linux")]
fn apply_verified_desktop_package(
    _brand: &AppBrandConfig,
    app: tauri::AppHandle,
    _clean_tag: &str,
    install_kind: &str,
    download_path: &Path,
) -> Result<UpdateInstallResult, String> {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    if install_kind == "linux_appimage" {
        let appimage = std::env::var_os("APPIMAGE")
            .map(std::path::PathBuf::from)
            .ok_or_else(|| "APPIMAGE path is unavailable".to_string())?;
        let staged = appimage.with_extension("AppImage.new");
        fs::copy(download_path, &staged)
            .map_err(|e| format!("Could not stage updated AppImage: {e}"))?;
        let mut perms = fs::metadata(&staged)
            .map_err(|e| format!("Could not inspect AppImage permissions: {e}"))?
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&staged, perms)
            .map_err(|e| format!("Could not make updated AppImage executable: {e}"))?;
        fs::rename(&staged, &appimage)
            .map_err(|e| format!("Could not replace current AppImage: {e}"))?;
        let _ = fs::remove_file(download_path);

        Command::new(&appimage)
            .spawn()
            .map_err(|e| format!("Could not relaunch updated AppImage: {e}"))?;
        schedule_exit(app, 250);
        return Ok(UpdateInstallResult {
            status: "restarting".to_string(),
            message: "Verified update installed. Restarting app…".to_string(),
            file_path: None,
            command: None,
        });
    }

    let file_name = download_path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let target_dir = std::env::var_os("HOME")
        .map(|h| std::path::PathBuf::from(h).join("Downloads"))
        .filter(|d| d.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    let final_path = target_dir.join(&file_name);
    if final_path != download_path {
        if fs::rename(download_path, &final_path).is_err() {
            fs::copy(download_path, &final_path)
                .map_err(|e| format!("Could not save verified .deb: {e}"))?;
            let _ = fs::remove_file(download_path);
        }
    }
    let path_str = final_path.to_string_lossy().into_owned();
    Ok(UpdateInstallResult {
        status: "downloaded_manual".to_string(),
        message: "Verified .deb package downloaded. Install it with apt:".to_string(),
        file_path: Some(path_str.clone()),
        command: Some(format!("sudo apt install \"{path_str}\"")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use std::io::Write;

    #[test]
    fn validates_release_tags() {
        assert_eq!(validate_tag("v1.0.0").unwrap(), "v1.0.0");
        assert_eq!(validate_tag("1.0.0").unwrap(), "v1.0.0");
        assert_eq!(validate_tag("v1.2.3-rc.1").unwrap(), "v1.2.3-rc.1");
        assert!(validate_tag("").is_err());
        assert!(validate_tag("v0.4").is_err());
        assert!(validate_tag("../evil").is_err());
    }

    #[test]
    fn resolves_parameterized_asset_names() {
        assert_eq!(
            expected_asset_name(
                "duplicate-image-cleaner",
                "windows",
                "x64",
                "windows_portable",
                "v1.0.0"
            )
            .unwrap(),
            "duplicate-image-cleaner-v1.0.0-windows-x64-portable.exe"
        );
        assert_eq!(
            expected_asset_name(
                "duplicate-file-cleaner",
                "linux",
                "arm64",
                "linux_appimage",
                "v1.0.0"
            )
            .unwrap(),
            "duplicate-file-cleaner-v1.0.0-linux-arm64.AppImage"
        );
        assert_eq!(
            expected_asset_name(
                "duplicate-file-cleaner",
                "android",
                "arm64",
                "android_apk",
                "v1.0.0"
            )
            .unwrap(),
            "duplicate-file-cleaner-v1.0.0-android-arm64.apk"
        );
        assert!(expected_asset_name("x", "macos", "x64", "macos_dmg", "v1.0.0").is_err());
    }

    #[test]
    fn ed25519_and_sha256_roundtrip_and_tamper_rejection() {
        let mut temp = tempfile::NamedTempFile::new().unwrap();
        temp.write_all(b"fake-release-binary-content").unwrap();
        temp.flush().unwrap();

        let digest_hex = compute_file_sha256_hex(temp.path()).unwrap();
        let sums = format!("{digest_hex}  duplicate-file-cleaner-v1.0.0-linux-x64.AppImage\n");
        let signing_key = SigningKey::from_bytes(&[7u8; 32]);
        let verifying_key = signing_key.verifying_key();
        let pub_b64 = BASE64.encode(verifying_key.to_bytes());
        let sig_b64 = BASE64.encode(signing_key.sign(sums.as_bytes()).to_bytes());

        assert!(verify_sums_signature(sums.as_bytes(), &sig_b64, &pub_b64).is_ok());
        assert!(verify_downloaded_file(
            &pub_b64,
            temp.path(),
            sums.as_bytes(),
            &sig_b64,
            "duplicate-file-cleaner-v1.0.0-linux-x64.AppImage"
        )
        .is_ok());

        let tampered_sums = format!("{digest_hex}  other-file.bin\n");
        assert!(verify_sums_signature(tampered_sums.as_bytes(), &sig_b64, &pub_b64).is_err());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn sister_install_rejects_unknown_slug_and_invalid_tag() {
        assert!(download_and_install_sister_app("unknown-app", "v1.0.0".to_string()).is_err());
        assert!(
            download_and_install_sister_app("duplicate-image-cleaner", "../bad".to_string())
                .is_err()
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn swap_script_handles_non_ascii_and_special_characters_in_paths() {
        assert!(WINDOWS_SWAP_SCRIPT.is_ascii());
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("程序 100% café");
        std::fs::create_dir_all(&dir).unwrap();
        let (src, dst) = (dir.join("new.cmd"), dir.join("应用.cmd"));
        // The "app" is a script that proves it was started from the right folder, then exits.
        std::fs::write(&src, "@echo off\r\ncd /d \"%~dp0\"\r\necho new> started.txt\r\nexit\r\n").unwrap();
        std::fs::write(&dst, "old").unwrap();
        let script = root.path().join("swap.cmd");
        std::fs::write(&script, WINDOWS_SWAP_SCRIPT).unwrap();

        let _ = std::process::Command::new("cmd.exe")
            .arg("/C")
            .arg(&script)
            .env("DC_SRC", &src)
            .env("DC_DST", &dst)
            .env_remove("DC_KEY")
            // The started window must not keep the test runner's pipes open.
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(!src.exists() && std::fs::read_to_string(&dst).unwrap().contains("started"));
        assert!(!script.exists(), "script removes itself");
        let marker = dir.join("started.txt");
        for _ in 0..50 {
            if marker.exists() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        panic!("updated app was not started");
    }
}
