use crate::analyzer::{FileAnalyzer, ScanMode};
use anyhow::{anyhow, ensure, Result};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, File, Metadata},
    io::{BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
    time::{SystemTime, UNIX_EPOCH},
};
use walkdir::WalkDir;

pub const QUICK_SAMPLE_BYTES: usize = 4096;

#[derive(Debug, Clone, Deserialize)]
pub struct RootFolder {
    pub path: PathBuf,
    pub protected: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
pub struct ScanOptions {
    #[serde(default = "default_true")]
    pub include_subfolders: bool,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub excluded_extensions: Vec<String>,
    #[serde(default)]
    pub mode: ScanMode,
    #[serde(default)]
    pub include_hidden: bool,
    #[serde(default)]
    pub min_size: u64,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            include_subfolders: true,
            extensions: Vec::new(),
            excluded_extensions: Vec::new(),
            mode: ScanMode::Standard,
            include_hidden: false,
            min_size: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileStamp {
    pub size: u64,
    pub modified_raw: u64,
    pub created_raw: u64,
    #[cfg(unix)]
    pub dev: u64,
    #[cfg(unix)]
    pub ino: u64,
}

impl FileStamp {
    pub fn from_metadata(meta: &Metadata) -> Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            Ok(Self {
                size: meta.file_size(),
                modified_raw: meta.last_write_time(),
                created_raw: meta.creation_time(),
            })
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Self {
                size: meta.size(),
                modified_raw: meta.mtime_nsec() as u64 ^ ((meta.mtime() as u64) << 32),
                created_raw: meta.ctime_nsec() as u64 ^ ((meta.ctime() as u64) << 32),
                dev: meta.dev(),
                ino: meta.ino(),
            })
        }
        #[cfg(not(any(windows, unix)))]
        {
            Ok(Self {
                size: meta.len(),
                modified_raw: system_time_millis(meta.modified()?),
                created_raw: meta.created().map(system_time_millis).unwrap_or(0),
            })
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FileItem {
    pub id: usize,
    pub path: PathBuf,
    pub name: String,
    pub rank: usize,
    pub protected: bool,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    pub width: u32,
    pub height: u32,
    pub frames: u32,
    #[serde(skip)]
    pub stamp: FileStamp,
    #[serde(skip)]
    pub hash: blake3::Hash,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct ScanReport {
    pub groups: Vec<Vec<FileItem>>,
    pub errors: Vec<String>,
    pub count: usize,
}

#[derive(Debug, Default)]
pub struct ScanSession {
    pub roots: Vec<RootFolder>,
    pub report: ScanReport,
    pub mode: ScanMode,
    pub exact_file: bool,
}

pub struct ScanProgress<'a> {
    pub cancel: &'a AtomicBool,
    pub done: &'a AtomicUsize,
    pub total: &'a AtomicUsize,
    pub phase: &'a std::sync::Mutex<String>,
    pub next_id: &'a AtomicUsize,
    pub finding_label: &'a str,
    pub analyzing_label: &'a str,
}

impl<'a> ScanProgress<'a> {
    fn set_phase(&self, label: &str) {
        if let Ok(mut p) = self.phase.lock() {
            *p = label.to_string();
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(SeqCst)
    }
}

pub fn system_time_millis(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

pub fn strip_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    }
}

pub fn paths_are_separate(a: &Path, b: &Path) -> bool {
    !a.starts_with(b) && !b.starts_with(a)
}

pub fn validate_roots(roots: &[RootFolder]) -> Result<Vec<RootFolder>> {
    ensure!(!roots.is_empty(), "Add at least one folder to scan");
    ensure!(
        roots.iter().any(|r| !r.protected),
        "Add at least one target folder"
    );

    let mut canonical = Vec::with_capacity(roots.len());
    for root in roots {
        let path = root
            .path
            .canonicalize()
            .map_err(|e| anyhow!("Folder unavailable ({}): {e}", root.path.display()))?;
        ensure!(path.is_dir(), "Not a folder: {}", path.display());
        ensure!(
            canonical
                .iter()
                .all(|other: &RootFolder| paths_are_separate(&other.path, &path)),
            "Choose separate folders without nested or duplicate paths"
        );
        canonical.push(RootFolder {
            path,
            protected: root.protected,
        });
    }
    Ok(canonical)
}

/// Returns a stable `(volume, file_id)` tuple for detecting hardlinks to the same physical file.
pub fn physical_file_id(path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(path).ok()?;
        let dev = meta.dev();
        let ino = meta.ino();
        if ino == 0 {
            None
        } else {
            Some((dev, ino))
        }
    }
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;

        #[repr(C)]
        struct FileTime {
            dw_low_date_time: u32,
            dw_high_date_time: u32,
        }

        #[repr(C)]
        struct ByHandleFileInformation {
            dw_file_attributes: u32,
            ft_creation_time: FileTime,
            ft_last_access_time: FileTime,
            ft_last_write_time: FileTime,
            dw_volume_serial_number: u32,
            n_file_size_high: u32,
            n_file_size_low: u32,
            n_number_of_links: u32,
            n_file_index_high: u32,
            n_file_index_low: u32,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn GetFileInformationByHandle(
                h_file: *mut c_void,
                lp_file_information: *mut ByHandleFileInformation,
            ) -> i32;
        }

        let file = File::open(path).ok()?;
        let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) };
        if ok == 0 {
            return None;
        }
        let info = unsafe { info.assume_init() };
        let index = ((info.n_file_index_high as u64) << 32) | (info.n_file_index_low as u64);
        if info.dw_volume_serial_number == 0 && index == 0 {
            None
        } else {
            Some((info.dw_volume_serial_number as u64, index))
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        None
    }
}

pub fn verify_file_item(item: &FileItem) -> Result<()> {
    let meta = fs::symlink_metadata(&item.path)?;
    ensure!(
        meta.is_file() && !meta.file_type().is_symlink(),
        "File is missing or became a link"
    );
    ensure!(item.path.canonicalize()? == item.path, "File path changed");
    let current = FileStamp::from_metadata(&meta)?;
    ensure!(current == item.stamp, "File changed since scan");
    Ok(())
}

/// Fast pre-filter fingerprint for files > 8 KiB: BLAKE3(size_le || head 4 KiB || tail 4 KiB).
pub fn quick_sample_hash(path: &Path, size: u64) -> Result<blake3::Hash> {
    let mut file = File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    hasher.update(&size.to_le_bytes());

    let mut head = [0u8; QUICK_SAMPLE_BYTES];
    let head_read = read_up_to(&mut file, &mut head)?;
    hasher.update(&head[..head_read]);

    if size > (QUICK_SAMPLE_BYTES as u64) * 2 {
        file.seek(SeekFrom::End(-(QUICK_SAMPLE_BYTES as i64)))?;
        let mut tail = [0u8; QUICK_SAMPLE_BYTES];
        let tail_read = read_up_to(&mut file, &mut tail)?;
        hasher.update(&tail[..tail_read]);
    }
    Ok(hasher.finalize())
}

fn read_up_to(file: &mut File, buf: &mut [u8]) -> Result<usize> {
    let mut filled = 0usize;
    while filled < buf.len() {
        let n = file.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

pub fn hash_file_streaming(path: &Path) -> Result<blake3::Hash> {
    let mut reader = BufReader::with_capacity(64 * 1024, File::open(path)?);
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize())
}

fn verify_pair_bytes_identical(keep: &FileItem, candidate: &FileItem) -> Result<()> {
    verify_file_item(keep)?;
    verify_file_item(candidate)?;
    ensure!(keep.size == candidate.size, "File sizes differ");

    let mut r1 = BufReader::with_capacity(64 * 1024, File::open(&keep.path)?);
    let mut r2 = BufReader::with_capacity(64 * 1024, File::open(&candidate.path)?);
    let mut h1 = blake3::Hasher::new();
    let mut h2 = blake3::Hasher::new();
    let mut b1 = [0u8; 64 * 1024];
    let mut b2 = [0u8; 64 * 1024];

    loop {
        let n1 = r1.read(&mut b1)?;
        let n2 = r2.read(&mut b2)?;
        ensure!(n1 == n2 && b1[..n1] == b2[..n2], "File contents changed since scan");
        if n1 == 0 {
            break;
        }
        h1.update(&b1[..n1]);
        h2.update(&b2[..n2]);
    }
    ensure!(
        h1.finalize() == keep.hash && h2.finalize() == candidate.hash,
        "File hash changed since scan"
    );
    verify_file_item(keep)?;
    verify_file_item(candidate)?;
    Ok(())
}

/// Re-verify both files using either exact bytes or the app's content analyzer.
pub fn verify_pair_identical(
    keep: &FileItem,
    candidate: &FileItem,
    exact_file: bool,
    analyzer: &dyn FileAnalyzer,
) -> Result<()> {
    if exact_file {
        return verify_pair_bytes_identical(keep, candidate);
    }
    verify_file_item(keep)?;
    verify_file_item(candidate)?;
    analyzer.verify_standard_pair(&keep.path, keep.hash, &candidate.path, candidate.hash)?;
    verify_file_item(keep)?;
    verify_file_item(candidate)?;
    Ok(())
}

struct DiscoveredFile {
    path: PathBuf,
    rank: usize,
    protected: bool,
    size: u64,
}

fn read_single_exact(item: &DiscoveredFile, next_id: &AtomicUsize) -> Result<FileItem> {
    let meta = fs::symlink_metadata(&item.path)?;
    ensure!(
        meta.is_file() && !meta.file_type().is_symlink(),
        "Unexpected link or non-file"
    );
    let canonical = item.path.canonicalize()?;
    ensure!(canonical == item.path, "File path resolves outside root");

    let stamp = FileStamp::from_metadata(&meta)?;
    let hash = hash_file_streaming(&item.path)?;
    let modified = system_time_millis(meta.modified()?);
    let created = meta.created().map(system_time_millis).unwrap_or(modified);
    let name = item
        .path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| anyhow!("Missing filename"))?;

    let entry = FileItem {
        id: next_id.fetch_add(1, SeqCst),
        path: canonical,
        name,
        rank: item.rank,
        protected: item.protected,
        size: stamp.size,
        modified,
        created,
        width: 0,
        height: 0,
        frames: 1,
        stamp,
        hash,
    };
    verify_file_item(&entry)?;
    Ok(entry)
}

fn read_single_standard(
    item: &DiscoveredFile,
    analyzer: &dyn FileAnalyzer,
    next_id: &AtomicUsize,
) -> Result<FileItem> {
    let meta = fs::symlink_metadata(&item.path)?;
    ensure!(
        meta.is_file() && !meta.file_type().is_symlink(),
        "Unexpected link or non-file"
    );
    let canonical = item.path.canonicalize()?;
    ensure!(canonical == item.path, "File path resolves outside root");

    let stamp = FileStamp::from_metadata(&meta)?;
    let analyzed = analyzer.analyze_standard(&item.path)?;
    let modified = system_time_millis(meta.modified()?);
    let created = meta.created().map(system_time_millis).unwrap_or(modified);
    let name = item
        .path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| anyhow!("Missing filename"))?;

    let entry = FileItem {
        id: next_id.fetch_add(1, SeqCst),
        path: canonical,
        name,
        rank: item.rank,
        protected: item.protected,
        size: stamp.size,
        modified,
        created,
        width: analyzed.metrics.width,
        height: analyzed.metrics.height,
        frames: analyzed.metrics.frames.max(1),
        stamp,
        hash: analyzed.hash,
    };
    verify_file_item(&entry)?;
    Ok(entry)
}

fn is_hidden_entry(entry: &walkdir::DirEntry) -> bool {
    entry.depth() > 0 && entry.file_name().to_string_lossy().starts_with('.')
}

fn bucket_valid<T>(bucket: &[T], compare_mode: bool, is_protected: impl Fn(&T) -> bool) -> bool {
    bucket.len() >= 2
        && (!compare_mode
            || (bucket.iter().any(&is_protected) && bucket.iter().any(|x| !is_protected(x))))
}

pub fn scan_folders(
    roots: Vec<RootFolder>,
    options: &ScanOptions,
    analyzer: &dyn FileAnalyzer,
    progress: &ScanProgress<'_>,
) -> Result<ScanSession> {
    let roots = validate_roots(&roots)?;
    let compare_mode = roots.iter().any(|r| r.protected);
    let exact_file = analyzer.pre_buckets_by_size(options.mode);
    let mut report = ScanReport::default();

    // Phase 1: Discover candidate files without following symlinks.
    progress.set_phase(progress.finding_label);
    progress.done.store(0, SeqCst);
    progress.total.store(0, SeqCst);

    let mut discovered = Vec::new();
    for (rank, root) in roots.iter().enumerate() {
        let mut walker = WalkDir::new(&root.path).follow_links(false);
        if !options.include_subfolders {
            walker = walker.max_depth(1);
        }
        for entry_result in walker
            .into_iter()
            .filter_entry(|e| options.include_hidden || !is_hidden_entry(e))
        {
            ensure!(!progress.cancelled(), "Scan cancelled");
            let entry = match entry_result {
                Ok(e) => e,
                Err(e) => {
                    report.errors.push(e.to_string());
                    continue;
                }
            };
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            if !analyzer.accepts_file(path, &options.extensions, &options.excluded_extensions) {
                continue;
            }
            let need_size = exact_file || options.min_size > 0;
            let size = if need_size {
                match fs::symlink_metadata(path) {
                    Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => meta.len(),
                    Ok(_) => continue,
                    Err(e) => {
                        report
                            .errors
                            .push(format!("{} — {e}", strip_verbatim_prefix(path)));
                        continue;
                    }
                }
            } else {
                0
            };
            if exact_file && analyzer.skips_empty_files() && size == 0 {
                continue;
            }
            if options.min_size > 0 && size < options.min_size {
                continue;
            }
            discovered.push(DiscoveredFile {
                path: path.to_path_buf(),
                rank,
                protected: root.protected,
                size,
            });
            progress.done.store(discovered.len(), SeqCst);
        }
    }

    report.count = discovered.len();

    // Stage 2 (exact-file mode): pre-bucket by size, then by 4 KiB head/tail quick sample (> 8 KiB).
    let work_items: Vec<DiscoveredFile> = if exact_file {
        let mut by_size: HashMap<u64, Vec<DiscoveredFile>> = HashMap::new();
        for item in discovered {
            by_size.entry(item.size).or_default().push(item);
        }
        let size_survivors: Vec<DiscoveredFile> = by_size
            .into_values()
            .filter(|bucket| bucket_valid(bucket, compare_mode, |p| p.protected))
            .flatten()
            .collect();

        let (small_items, large_items): (Vec<DiscoveredFile>, Vec<DiscoveredFile>) = size_survivors
            .into_iter()
            .partition(|item| item.size <= (QUICK_SAMPLE_BYTES as u64) * 2);

        let mut survivors = small_items;
        if !large_items.is_empty() {
            progress.set_phase("Sampling candidates");
            progress.total.store(large_items.len(), SeqCst);
            progress.done.store(0, SeqCst);

            let sampled: Vec<(DiscoveredFile, Result<blake3::Hash>)> = large_items
                .into_par_iter()
                .map(|item| {
                    if progress.cancelled() {
                        return (item, Err(anyhow!("Scan cancelled")));
                    }
                    let res = quick_sample_hash(&item.path, item.size);
                    progress.done.fetch_add(1, SeqCst);
                    (item, res)
                })
                .collect();

            ensure!(!progress.cancelled(), "Scan cancelled");

            let mut by_quick: HashMap<(u64, blake3::Hash), Vec<DiscoveredFile>> = HashMap::new();
            for (item, res) in sampled {
                match res {
                    Ok(h) => by_quick.entry((item.size, h)).or_default().push(item),
                    Err(err) => report
                        .errors
                        .push(format!("{} — {err}", strip_verbatim_prefix(&item.path))),
                }
            }
            for bucket in by_quick.into_values() {
                if bucket_valid(&bucket, compare_mode, |p| p.protected) {
                    survivors.extend(bucket);
                }
            }
        }
        survivors
    } else {
        discovered
    };

    // Stage 3: Full streaming BLAKE3 (`exact_file`) or content analysis (`standard`) in parallel.
    progress.total.store(work_items.len(), SeqCst);
    progress.done.store(0, SeqCst);
    progress.set_phase(if exact_file {
        "Hashing files"
    } else {
        progress.analyzing_label
    });

    let results: Vec<(usize, Result<FileItem>)> = work_items
        .par_iter()
        .enumerate()
        .map(|(idx, item)| {
            if progress.cancelled() {
                return (idx, Err(anyhow!("Scan cancelled")));
            }
            let res = if exact_file {
                read_single_exact(item, progress.next_id)
            } else {
                read_single_standard(item, analyzer, progress.next_id)
            };
            progress.done.fetch_add(1, SeqCst);
            (idx, res)
        })
        .collect();

    ensure!(!progress.cancelled(), "Scan cancelled");

    let mut buckets: HashMap<blake3::Hash, Vec<FileItem>> = HashMap::new();
    for (idx, result) in results {
        match result {
            Ok(item) => buckets.entry(item.hash).or_default().push(item),
            Err(err) => report.errors.push(format!(
                "{} — {err}",
                strip_verbatim_prefix(&work_items[idx].path)
            )),
        }
    }

    // Final stage: Verify candidate duplicate buckets to rule out collisions or mid-scan edits.
    let candidates: Vec<Vec<FileItem>> = buckets
        .into_values()
        .filter(|group| bucket_valid(group, compare_mode, |p| p.protected))
        .collect();

    progress.set_phase("Verifying matches");
    progress.total.store(candidates.len(), SeqCst);
    progress.done.store(0, SeqCst);

    for group in candidates {
        ensure!(!progress.cancelled(), "Scan cancelled");
        let mut ordered = group;
        ordered.sort_by_key(|p| (!p.protected, p.rank, p.path.clone()));

        let anchor = ordered[0].clone();
        let mut verified = vec![anchor.clone()];
        for member in ordered.into_iter().skip(1) {
            ensure!(!progress.cancelled(), "Scan cancelled");
            match verify_pair_identical(&anchor, &member, exact_file, analyzer) {
                Ok(()) => verified.push(member),
                Err(err) => report
                    .errors
                    .push(format!("{} — {err}", strip_verbatim_prefix(&member.path))),
            }
        }

        if analyzer.exclude_hardlinks() {
            let mut seen_phys = std::collections::HashSet::new();
            verified.retain(|item| match physical_file_id(&item.path) {
                Some(pid) => seen_phys.insert(pid),
                None => true,
            });
        }

        if bucket_valid(&verified, compare_mode, |p| p.protected) {
            if exact_file {
                for item in &mut verified {
                    let metrics = analyzer.read_metrics(&item.path);
                    item.width = metrics.width;
                    item.height = metrics.height;
                    item.frames = metrics.frames.max(1);
                }
            }
            report.groups.push(verified);
        }
        progress.done.fetch_add(1, SeqCst);
    }

    ensure!(!progress.cancelled(), "Scan cancelled");
    Ok(ScanSession {
        roots,
        report,
        mode: options.mode,
        exact_file,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyzer::DefaultExactFileAnalyzer;
    use std::sync::Mutex;

    fn run_exact_scan(root: PathBuf, options: ScanOptions) -> ScanSession {
        let cancel = AtomicBool::new(false);
        let done = AtomicUsize::new(0);
        let total = AtomicUsize::new(0);
        let phase = Mutex::new(String::new());
        let next_id = AtomicUsize::new(1);
        let progress = ScanProgress {
            cancel: &cancel,
            done: &done,
            total: &total,
            phase: &phase,
            next_id: &next_id,
            finding_label: "Finding files",
            analyzing_label: "Hashing files",
        };
        scan_folders(
            vec![RootFolder {
                path: root,
                protected: false,
            }],
            &options,
            &DefaultExactFileAnalyzer,
            &progress,
        )
        .unwrap()
    }

    #[test]
    fn exact_pipeline_samples_head_and_tail_and_skips_empty() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("files");
        fs::create_dir_all(&root).unwrap();

        let mut base = vec![0x41u8; 20 * 1024];
        for (i, b) in base.iter_mut().enumerate() {
            *b = ((i * 31) % 251) as u8;
        }
        fs::write(root.join("dup_a.bin"), &base).unwrap();
        fs::write(root.join("dup_b.dat"), &base).unwrap();

        // Same size and head, different tail -> rejected by quick sample hash.
        let mut diff_tail = base.clone();
        *diff_tail.last_mut().unwrap() ^= 0xFF;
        fs::write(root.join("diff_tail.bin"), &diff_tail).unwrap();

        // Same size, head, and tail, different middle -> rejected by full BLAKE3 hash.
        let mut diff_mid = base.clone();
        diff_mid[10 * 1024] ^= 0xAA;
        fs::write(root.join("diff_mid.bin"), &diff_mid).unwrap();

        // Small identical files (<= 8 KiB) skip quick sample directly to full BLAKE3.
        fs::write(root.join("small_1"), b"exact small bytes").unwrap();
        fs::write(root.join("small_2"), b"exact small bytes").unwrap();

        // Empty files skipped.
        fs::write(root.join("empty_1"), b"").unwrap();
        fs::write(root.join("empty_2"), b"").unwrap();

        let session = run_exact_scan(root.clone(), ScanOptions::default());
        assert_eq!(session.report.count, 6);
        assert_eq!(session.report.groups.len(), 2);
        assert!(session.report.errors.is_empty());

        // With min_size = 1024, small files are filtered out leaving only the 20 KiB pair.
        let big_only = run_exact_scan(
            root,
            ScanOptions {
                min_size: 1024,
                ..ScanOptions::default()
            },
        );
        assert_eq!(big_only.report.count, 4);
        assert_eq!(big_only.report.groups.len(), 1);
        assert_eq!(big_only.report.groups[0].len(), 2);
    }

    #[test]
    fn skips_hidden_by_default_and_respects_include_hidden() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("scan_root");
        let hidden = root.join(".cache");
        fs::create_dir_all(&hidden).unwrap();

        fs::write(root.join("a.txt"), b"hello duplicate").unwrap();
        fs::write(root.join("b.txt"), b"hello duplicate").unwrap();
        fs::write(hidden.join("c.txt"), b"hello duplicate").unwrap();
        fs::write(root.join(".dot.txt"), b"hello duplicate").unwrap();

        let def = run_exact_scan(root.clone(), ScanOptions::default());
        assert_eq!(def.report.count, 2);
        assert_eq!(def.report.groups[0].len(), 2);

        let all = run_exact_scan(
            root,
            ScanOptions {
                include_hidden: true,
                ..ScanOptions::default()
            },
        );
        assert_eq!(all.report.count, 4);
        assert_eq!(all.report.groups[0].len(), 4);
    }

    #[test]
    fn excludes_hardlinks_pointing_to_same_physical_file() {
        let dir = tempfile::tempdir().unwrap();
        let root_hl_only = dir.path().join("hl_only");
        let root_mixed = dir.path().join("mixed");
        fs::create_dir_all(&root_hl_only).unwrap();
        fs::create_dir_all(&root_mixed).unwrap();

        let payload = b"shared physical file content 1234567890";
        let a = root_hl_only.join("a.bin");
        let b = root_hl_only.join("b.bin");
        fs::write(&a, payload).unwrap();
        fs::hard_link(&a, &b).unwrap();

        let only_hl = run_exact_scan(root_hl_only, ScanOptions::default());
        assert_eq!(only_hl.report.count, 2);
        assert!(only_hl.report.groups.is_empty(), "hardlink pair must not appear as duplicate group");

        let x = root_mixed.join("x.bin");
        let y = root_mixed.join("y.bin");
        let z = root_mixed.join("z.bin");
        fs::write(&x, payload).unwrap();
        fs::hard_link(&x, &y).unwrap();
        fs::write(&z, payload).unwrap();

        let mixed = run_exact_scan(root_mixed, ScanOptions::default());
        assert_eq!(mixed.report.count, 3);
        assert_eq!(mixed.report.groups.len(), 1);
        assert_eq!(mixed.report.groups[0].len(), 2, "only one hardlink path plus real copy should remain");
        assert!(mixed.report.groups[0].iter().any(|f| f.name == "z.bin"));
    }

    #[test]
    fn excluded_extensions_filters_unchecked_categories_while_keeping_other_and_extensionless() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("cats");
        fs::create_dir_all(&root).unwrap();

        let payload = b"category filter test content 9876543210";
        fs::write(root.join("pic1.JPG"), payload).unwrap();
        fs::write(root.join("pic2.jpg"), payload).unwrap();
        fs::write(root.join("disk1.iso"), payload).unwrap();
        fs::write(root.join("disk2.iso"), payload).unwrap();
        fs::write(root.join("raw1"), payload).unwrap();
        fs::write(root.join("raw2"), payload).unwrap();

        let session = run_exact_scan(
            root,
            ScanOptions {
                extensions: Vec::new(),
                excluded_extensions: vec!["jpg".to_string()],
                ..ScanOptions::default()
            },
        );
        assert_eq!(session.report.count, 4);
        assert_eq!(session.report.groups.len(), 1);
        assert_eq!(session.report.groups[0].len(), 4);
        assert!(session.report.groups[0].iter().all(|f| !f.name.to_lowercase().ends_with(".jpg")));
    }
}
