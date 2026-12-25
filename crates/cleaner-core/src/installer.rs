use crate::config::AppBrandConfig;
#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::fs;
#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::path::PathBuf;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
fn windows_install_dir_for(app_name: &str) -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(local).join("Programs").join(app_name))
}

#[cfg(target_os = "windows")]
fn windows_start_menu_shortcut_for(app_name: &str) -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(
        PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join(format!("{app_name}.lnk")),
    )
}

#[cfg(target_os = "windows")]
fn windows_uninstall_key_for(uninstall_key_name: &str) -> String {
    format!(r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\{uninstall_key_name}")
}

#[cfg(target_os = "windows")]
fn is_inside_dir_ci(path: &std::path::Path, dir: &std::path::Path) -> bool {
    let p = path.to_string_lossy().replace('/', "\\").to_lowercase();
    let d = dir
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase();
    p == d || p.starts_with(&format!("{d}\\"))
}

#[cfg(target_os = "windows")]
pub fn can_self_install(brand: &AppBrandConfig) -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let mut installed_dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = windows_install_dir_for(brand.app_name) {
        installed_dirs.push(dir);
    }
    for var in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(var) {
            installed_dirs.push(PathBuf::from(base).join(brand.app_name));
        }
    }
    !installed_dirs
        .iter()
        .any(|dir| is_inside_dir_ci(&exe, dir))
}

#[cfg(target_os = "windows")]
pub fn install_windows_portable_binary(
    app_name: &str,
    slug: &str,
    version: &str,
    uninstall_key_name: &str,
    source_exe: &std::path::Path,
) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let install_dir =
        windows_install_dir_for(app_name).ok_or_else(|| "LOCALAPPDATA is unavailable".to_string())?;
    let target_exe = install_dir.join(format!("{slug}.exe"));

    fs::create_dir_all(&install_dir)
        .map_err(|e| format!("Could not create install folder: {e}"))?;

    if source_exe != target_exe {
        fs::copy(source_exe, &target_exe).map_err(|e| {
            if e.raw_os_error() == Some(32)
                || (e.kind() == std::io::ErrorKind::PermissionDenied && target_exe.exists())
            {
                format!("Close the running {app_name} window and try again.")
            } else {
                format!("Could not install app: {e}")
            }
        })?;
    }

    if let Some(shortcut) = windows_start_menu_shortcut_for(app_name) {
        if let Some(parent) = shortcut.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let status = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:DC_SHORTCUT_PATH); $s.TargetPath = $env:DC_TARGET_EXE; $s.WorkingDirectory = Split-Path -Parent $env:DC_TARGET_EXE; $s.IconLocation = $env:DC_TARGET_EXE + ',0'; $s.Save()",
            ])
            .env("DC_SHORTCUT_PATH", &shortcut)
            .env("DC_TARGET_EXE", &target_exe)
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("Could not create Start Menu shortcut: {e}"))?;
        if !status.success() {
            return Err("Could not create Start Menu shortcut".to_string());
        }
    }

    let uninstall_key = windows_uninstall_key_for(uninstall_key_name);
    let uninstall_cmd = format!("\"{}\" --uninstall", target_exe.to_string_lossy());
    let icon_value = format!("{},0", target_exe.to_string_lossy());
    let install_loc = install_dir.to_string_lossy().into_owned();
    let entries = [
        ("DisplayName", app_name),
        ("DisplayVersion", version),
        ("Publisher", "honneground"),
        ("DisplayIcon", icon_value.as_str()),
        ("InstallLocation", install_loc.as_str()),
        ("UninstallString", uninstall_cmd.as_str()),
    ];
    for (name, value) in entries {
        let _ = Command::new("reg")
            .args([
                "add",
                &uninstall_key,
                "/v",
                name,
                "/t",
                "REG_SZ",
                "/d",
                value,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    let _ = Command::new("reg")
        .args([
            "add",
            &uninstall_key,
            "/v",
            "NoModify",
            "/t",
            "REG_DWORD",
            "/d",
            "1",
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    let _ = Command::new("reg")
        .args([
            "add",
            &uninstall_key,
            "/v",
            "NoRepair",
            "/t",
            "REG_DWORD",
            "/d",
            "1",
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .status();

    Ok(install_loc)
}

#[cfg(target_os = "windows")]
pub fn install_self(brand: &AppBrandConfig) -> Result<String, String> {
    let current =
        std::env::current_exe().map_err(|e| format!("Could not locate executable: {e}"))?;
    install_windows_portable_binary(
        brand.app_name,
        brand.slug,
        brand.app_version,
        brand.windows_uninstall_key_name,
        &current,
    )
}

#[cfg(target_os = "windows")]
pub fn maybe_handle_uninstall_flag(brand: &AppBrandConfig) -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    if !std::env::args().any(|arg| arg == "--uninstall") {
        return false;
    }

    if let Some(shortcut) = windows_start_menu_shortcut_for(brand.app_name) {
        let _ = fs::remove_file(shortcut);
    }
    let uninstall_key = windows_uninstall_key_for(brand.windows_uninstall_key_name);
    let _ = Command::new("reg")
        .args(["delete", &uninstall_key, "/f"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();

    if let (Ok(exe), Some(install_dir)) = (std::env::current_exe(), windows_install_dir_for(brand.app_name)) {
        if is_inside_dir_ci(&exe, &install_dir) {
            let exe_s = exe.to_string_lossy();
            let dir_s = install_dir.to_string_lossy();
            let raw = format!(
                "/C ping 127.0.0.1 -n 2 > nul & del /f /q \"{exe_s}\" & rmdir \"{dir_s}\""
            );
            let _ = Command::new("cmd.exe")
                .raw_arg(raw)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        }
    }
    true
}

#[cfg(target_os = "linux")]
fn linux_install_path(brand: &AppBrandConfig) -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join(".local")
            .join("bin")
            .join(format!("{}.AppImage", brand.slug)),
    )
}

#[cfg(target_os = "linux")]
pub fn can_self_install(brand: &AppBrandConfig) -> bool {
    let Some(appimage) = std::env::var_os("APPIMAGE") else {
        return false;
    };
    let Some(target) = linux_install_path(brand) else {
        return false;
    };
    let src_canon = fs::canonicalize(&appimage).unwrap_or_else(|_| PathBuf::from(&appimage));
    let dst_canon = fs::canonicalize(&target).unwrap_or(target);
    src_canon != dst_canon
}

#[cfg(target_os = "linux")]
pub fn install_linux_appimage_binary(
    app_name: &str,
    slug: &str,
    comment: &str,
    categories: &str,
    icon_png: Option<&[u8]>,
    source_appimage: &std::path::Path,
) -> Result<String, String> {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME is unavailable".to_string())?;

    let target_bin = home
        .join(".local")
        .join("bin")
        .join(format!("{slug}.AppImage"));
    let desktop_path = home
        .join(".local")
        .join("share")
        .join("applications")
        .join(format!("{slug}.desktop"));

    if let Some(parent) = target_bin.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Could not create ~/.local/bin: {e}"))?;
    }
    if let Some(parent) = desktop_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create applications directory: {e}"))?;
    }

    fs::copy(source_appimage, &target_bin).map_err(|e| format!("Could not copy AppImage: {e}"))?;
    let mut perms = fs::metadata(&target_bin)
        .map_err(|e| format!("Could not read AppImage permissions: {e}"))?
        .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&target_bin, perms)
        .map_err(|e| format!("Could not make AppImage executable: {e}"))?;

    let icon_line = if let Some(png) = icon_png {
        let icon_path = home
            .join(".local")
            .join("share")
            .join("icons")
            .join("hicolor")
            .join("128x128")
            .join("apps")
            .join(format!("{slug}.png"));
        if let Some(parent) = icon_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Could not create icon directory: {e}"))?;
        }
        fs::write(&icon_path, png).map_err(|e| format!("Could not install icon: {e}"))?;
        format!("Icon={slug}\n")
    } else {
        String::new()
    };

    let desktop_content = format!(
        "[Desktop Entry]\nType=Application\nName={app_name}\nComment={comment}\nExec=\"{}\"\n{icon_line}Categories={categories}\nTerminal=false\n",
        target_bin.to_string_lossy(),
    );
    fs::write(&desktop_path, desktop_content)
        .map_err(|e| format!("Could not create desktop entry: {e}"))?;

    if let Some(dir) = desktop_path.parent() {
        let _ = Command::new("update-desktop-database").arg(dir).status();
    }

    Ok(target_bin.to_string_lossy().into_owned())
}

#[cfg(target_os = "linux")]
pub fn install_self(brand: &AppBrandConfig) -> Result<String, String> {
    let appimage = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .ok_or_else(|| "Self-installation is only available when running the AppImage".to_string())?;
    install_linux_appimage_binary(
        brand.app_name,
        brand.slug,
        brand.desktop_comment,
        brand.desktop_categories,
        Some(brand.linux_icon_png),
        &appimage,
    )
}

#[cfg(target_os = "linux")]
pub fn maybe_handle_uninstall_flag(_brand: &AppBrandConfig) -> bool {
    false
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn can_self_install(_brand: &AppBrandConfig) -> bool {
    false
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn install_self(_brand: &AppBrandConfig) -> Result<String, String> {
    Err("Self-installation is only available for portable desktop builds".to_string())
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn maybe_handle_uninstall_flag(_brand: &AppBrandConfig) -> bool {
    false
}
