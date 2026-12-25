use anyhow::Result;
use serde::Deserialize;
use std::{collections::BTreeSet, path::Path};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanMode {
    #[default]
    Standard,
    Fast,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FileMetrics {
    pub width: u32,
    pub height: u32,
    pub frames: u32,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct AudioMetadata {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration_ms: u64,
    pub sample_rate: u32,
    pub bit_depth: Option<u8>,
    pub bitrate_kbps: Option<u32>,
    pub channels: u8,
    pub cover_data_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AnalyzedFile {
    pub hash: blake3::Hash,
    pub metrics: FileMetrics,
}

/// Pluggable per-app analyzer injected into the shared scanner and runtime.
pub trait FileAnalyzer: Send + Sync + 'static {
    /// Returns true if `path` matches the app's supported formats and active `allowed_extensions`.
    fn accepts_path(&self, path: &Path, allowed_extensions: &[String]) -> bool;

    /// Returns true if `path` matches active `allowed_extensions` and is not excluded by `excluded_extensions`.
    /// When `allowed_extensions` is empty and `excluded_extensions` is non-empty, files without an
    /// extension or with an extension not listed in `excluded_extensions` are accepted.
    fn accepts_file(
        &self,
        path: &Path,
        allowed_extensions: &[String],
        excluded_extensions: &[String],
    ) -> bool {
        if !allowed_extensions.is_empty() || excluded_extensions.is_empty() {
            return self.accepts_path(path, allowed_extensions);
        }
        if !self.accepts_path(path, &[]) {
            return false;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            return true;
        };
        let lower = ext.to_ascii_lowercase();
        !excluded_extensions
            .iter()
            .any(|blocked| blocked.eq_ignore_ascii_case(&lower))
    }

    /// Returns true if `path` should be counted in the Android/custom folder browser listing.
    fn counts_in_directory_listing(&self, path: &Path) -> bool {
        self.accepts_path(path, &[])
    }

    /// Whether `mode` uses exact-file size bucketing + 4 KiB head/tail sampling + streaming BLAKE3.
    fn pre_buckets_by_size(&self, mode: ScanMode) -> bool {
        mode == ScanMode::Fast
    }

    /// Whether 0-byte files should be skipped in exact-file mode.
    fn skips_empty_files(&self) -> bool {
        true
    }

    /// Whether hardlinks pointing to the same physical file should be excluded from duplicate groups.
    fn exclude_hardlinks(&self) -> bool {
        false
    }

    /// Analyze a single file when `pre_buckets_by_size(mode)` is false (e.g., decoded image pixels).
    /// Every difference named in `compare` must change the returned hash.
    fn analyze_standard(&self, path: &Path, compare: &CompareOptions) -> Result<AnalyzedFile> {
        let _ = (path, compare);
        Err(anyhow::anyhow!("Standard content analyzer is not configured"))
    }

    /// Approximate bytes `analyze_standard` will hold while decoding `path`. Scan workers wait for
    /// each other when the total would exceed the shared budget.
    fn estimated_memory(&self, path: &Path) -> u64 {
        let _ = path;
        0
    }

    /// Optional lightweight metadata lookup performed after exact-file matches are found (e.g., image dimensions).
    fn read_metrics(&self, path: &Path) -> FileMetrics {
        let _ = path;
        FileMetrics {
            width: 0,
            height: 0,
            frames: 1,
        }
    }

    /// Names of the descriptive fields a file has filled in (title, location, cover art, ...), or
    /// `None` when the app has no such notion. Asked only for Standard mode matches, whose copies
    /// may differ here; the "Most Complete Info" keep rule prefers the longest list.
    fn details(&self, path: &Path) -> Option<Vec<String>> {
        let _ = path;
        None
    }

    /// Optional square thumbnail data URL for the Results group header.
    fn thumbnail(&self, path: &Path, size: u32) -> Result<String> {
        let _ = (path, size);
        Err(anyhow::anyhow!("Thumbnails are not supported for this file type"))
    }

    /// Optional aspect-preserving preview data URL for the Results inspector.
    fn preview(&self, path: &Path, max_w: u32, max_h: u32) -> Result<String> {
        let _ = (path, max_w, max_h);
        Err(anyhow::anyhow!("Previews are not supported for this file type"))
    }

    /// Optional embedded tags, technical specs, and album cover art for audio apps.
    fn audio_metadata(&self, path: &Path) -> Result<AudioMetadata> {
        let _ = path;
        Err(anyhow::anyhow!("Audio metadata is not supported for this file type"))
    }
}

/// Differences Standard mode normally ignores but the user asked to respect, such as
/// `color_profile`. Each app defines its own names; the UI lists them in its `matchOptions`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
#[serde(from = "Vec<String>")]
pub struct CompareOptions(BTreeSet<String>);

impl From<Vec<String>> for CompareOptions {
    fn from(names: Vec<String>) -> Self {
        // Names end up in the tab-separated fingerprint cache.
        let valid = |name: &String| {
            !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        };
        Self(names.into_iter().filter(valid).collect())
    }
}

impl CompareOptions {
    pub fn new(names: &[&str]) -> Self {
        names.iter().map(|n| n.to_string()).collect::<Vec<_>>().into()
    }

    pub fn has(&self, name: &str) -> bool {
        self.0.contains(name)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Mix extra content into a fingerprint. An empty `extras` leaves the hash as it was, so the
    /// default settings keep producing the plain content hash.
    pub fn extend_hash(hash: blake3::Hash, extras: &[(&str, blake3::Hash)]) -> blake3::Hash {
        if extras.is_empty() {
            return hash;
        }
        let mut hasher = blake3::Hasher::new();
        hasher.update(b"compare:v1\0");
        hasher.update(hash.as_bytes());
        for (name, extra) in extras {
            hasher.update(name.as_bytes());
            hasher.update(b"\0");
            hasher.update(extra.as_bytes());
        }
        hasher.finalize()
    }
}

/// How a scan decided that files match; cleanup re-checks them the same way.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Matching {
    pub exact_file: bool,
    pub compare: CompareOptions,
}

impl Matching {
    /// Identifies compatible fingerprints in the cache.
    pub(crate) fn cache_key(&self) -> String {
        if self.exact_file {
            return "x".to_string();
        }
        let mut key = "s".to_string();
        for name in &self.compare.0 {
            key.push(':');
            key.push_str(name);
        }
        key
    }
}

/// Helper for apps that match exact file bytes across all (or filtered) extensions.
pub fn accepts_extension_filter(path: &Path, allowed_extensions: &[String]) -> bool {
    if allowed_extensions.is_empty() {
        return true;
    }
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    allowed_extensions
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(&lower))
}

/// Default exact-file analyzer used by generic file deduplication apps and tests.
pub struct DefaultExactFileAnalyzer;

impl FileAnalyzer for DefaultExactFileAnalyzer {
    fn accepts_path(&self, path: &Path, allowed_extensions: &[String]) -> bool {
        accepts_extension_filter(path, allowed_extensions)
    }

    fn counts_in_directory_listing(&self, _path: &Path) -> bool {
        true
    }

    fn pre_buckets_by_size(&self, _mode: ScanMode) -> bool {
        true
    }

    fn exclude_hardlinks(&self) -> bool {
        true
    }
}
