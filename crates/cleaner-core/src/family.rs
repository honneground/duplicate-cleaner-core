use std::path::PathBuf;

#[derive(Debug, Clone, Copy)]
pub struct FamilyAppInfo {
    pub app_name: &'static str,
    pub slug: &'static str,
    pub repo_slug: &'static str,
    pub update_public_key_b64: &'static str,
    pub windows_uninstall_key_name: &'static str,
    pub desktop_comment: &'static str,
    pub desktop_categories: &'static str,
}

pub const FAMILY_APPS: &[FamilyAppInfo] = &[
    FamilyAppInfo {
        app_name: "Duplicate Image Cleaner",
        slug: "duplicate-image-cleaner",
        repo_slug: "honneground/duplicate-image-cleaner",
        update_public_key_b64: "IVDhBEN4L5sSEjyhpHjdDuhIs0OyDuSPzmhCLnuOb6Y=",
        windows_uninstall_key_name: "DuplicateImageCleaner",
        desktop_comment: "Find and safely remove exact duplicate images",
        desktop_categories: "Utility;Graphics;",
    },
    FamilyAppInfo {
        app_name: "Duplicate File Cleaner",
        slug: "duplicate-file-cleaner",
        repo_slug: "honneground/duplicate-file-cleaner",
        update_public_key_b64: "5IQy82TUNN8dbU6061vHsEdmWQu440uZSve3c4pjclI=",
        windows_uninstall_key_name: "DuplicateFileCleaner",
        desktop_comment: "Find and safely remove exact duplicate files",
        desktop_categories: "Utility;FileTools;",
    },
    FamilyAppInfo {
        app_name: "Duplicate Document Cleaner",
        slug: "duplicate-document-cleaner",
        repo_slug: "honneground/duplicate-document-cleaner",
        update_public_key_b64: "71IBL4xhe8TXw47V0WWxft5QDCpyuAFLhVPRtXy1hWs=",
        windows_uninstall_key_name: "DuplicateDocumentCleaner",
        desktop_comment: "Find and safely remove duplicate documents",
        desktop_categories: "Utility;Office;",
    },
    FamilyAppInfo {
        app_name: "Duplicate Music Cleaner",
        slug: "duplicate-music-cleaner",
        repo_slug: "honneground/duplicate-music-cleaner",
        update_public_key_b64: "Sk+7tyu6ouUwAahMNAw9Vfkh7yCR+/gHGyW1Q4W9d6g=",
        windows_uninstall_key_name: "DuplicateMusicCleaner",
        desktop_comment: "Find and safely remove duplicate music tracks using decoded PCM audio",
        desktop_categories: "Utility;AudioVideo;Audio;",
    },
];

pub fn find_family_app(slug: &str) -> Option<&'static FamilyAppInfo> {
    FAMILY_APPS.iter().find(|app| app.slug == slug)
}

#[cfg(target_os = "windows")]
pub fn find_installed_app_path(info: &FamilyAppInfo) -> Option<PathBuf> {
    let exe_name = format!("{}.exe", info.slug);
    let mut candidates = Vec::new();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let base = PathBuf::from(local);
        candidates.push(base.join("Programs").join(info.app_name).join(&exe_name));
        candidates.push(base.join(info.app_name).join(&exe_name));
    }
    for var in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(var) {
            candidates.push(PathBuf::from(base).join(info.app_name).join(&exe_name));
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(target_os = "macos")]
pub fn find_installed_app_path(info: &FamilyAppInfo) -> Option<PathBuf> {
    let bundle_name = format!("{}.app", info.app_name);
    let mut candidates = vec![PathBuf::from("/Applications").join(&bundle_name)];
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join("Applications").join(&bundle_name));
    }
    candidates.into_iter().find(|path| path.is_dir())
}

#[cfg(target_os = "linux")]
pub fn find_installed_app_path(info: &FamilyAppInfo) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(
            PathBuf::from(home)
                .join(".local")
                .join("bin")
                .join(format!("{}.AppImage", info.slug)),
        );
    }
    candidates.push(PathBuf::from("/usr/bin").join(info.slug));
    candidates.push(PathBuf::from("/usr/local/bin").join(info.slug));
    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn find_installed_app_path(_info: &FamilyAppInfo) -> Option<PathBuf> {
    None
}

pub fn list_installed_family_slugs() -> Vec<String> {
    FAMILY_APPS
        .iter()
        .filter(|app| find_installed_app_path(app).is_some())
        .map(|app| app.slug.to_string())
        .collect()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn launch_installed_family_app(slug: &str) -> Result<(), String> {
    use std::process::Command;

    let info = find_family_app(slug).ok_or_else(|| "Unknown app".to_string())?;
    let path = find_installed_app_path(info)
        .ok_or_else(|| format!("{} is not installed", info.app_name))?;

    #[cfg(target_os = "macos")]
    {
        let status = Command::new("open")
            .args(["-a", &path.to_string_lossy()])
            .status()
            .map_err(|e| format!("Could not launch {}: {e}", info.app_name))?;
        if !status.success() {
            return Err(format!("Could not launch {}", info.app_name));
        }
        return Ok(());
    }

    #[cfg(not(target_os = "macos"))]
    {
        Command::new(&path)
            .spawn()
            .map_err(|e| format!("Could not launch {}: {e}", info.app_name))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    use ed25519_dalek::VerifyingKey;

    #[test]
    fn family_catalog_contains_four_valid_apps() {
        assert_eq!(FAMILY_APPS.len(), 4);
        assert!(find_family_app("evil").is_none());
        for slug in [
            "duplicate-image-cleaner",
            "duplicate-file-cleaner",
            "duplicate-document-cleaner",
            "duplicate-music-cleaner",
        ] {
            let info = find_family_app(slug).expect("missing family app");
            let bytes = BASE64
                .decode(info.update_public_key_b64)
                .expect("invalid base64 public key");
            let arr: [u8; 32] = bytes.try_into().expect("public key must be 32 bytes");
            assert!(VerifyingKey::from_bytes(&arr).is_ok());
        }
    }
}
