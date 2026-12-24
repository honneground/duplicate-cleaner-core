#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AndroidStorageMode {
    /// Standard Photos permission + MediaStore Trash/Delete/Move (plus optional SAF move).
    MediaImages,
    /// Standard Audio permission + MediaStore Trash/Delete/Move (plus optional SAF move).
    MediaAudio,
    /// Storage Access Framework (`ACTION_OPEN_DOCUMENT_TREE`) exclusively — zero storage permissions.
    Saf,
}

#[derive(Debug, Clone, Copy)]
pub struct AppBrandConfig {
    pub app_name: &'static str,
    pub app_version: &'static str,
    pub slug: &'static str,
    pub repo_slug: &'static str,
    pub update_public_key_b64: &'static str,
    pub windows_uninstall_key_name: &'static str,
    pub desktop_comment: &'static str,
    pub desktop_categories: &'static str,
    pub linux_icon_png: &'static [u8],
    pub default_light_bg: &'static str,
    pub default_light_fg: &'static str,
    pub default_dark_bg: &'static str,
    pub default_dark_fg: &'static str,
    pub finding_phase_label: &'static str,
    pub analyzing_phase_label: &'static str,
    pub android_suggested_folders: &'static [&'static str],
    pub android_storage_mode: AndroidStorageMode,
}

impl AppBrandConfig {
    pub fn repo_url_prefix(&self) -> String {
        format!("https://github.com/{}", self.repo_slug)
    }

    pub fn releases_download_base(&self) -> String {
        format!("https://github.com/{}/releases/download", self.repo_slug)
    }
}
