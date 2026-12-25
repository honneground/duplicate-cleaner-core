use crate::analyzer::{
    AnalyzedFile, CompareOptions, FileAnalyzer, FileMetrics, Matching, ScanMode,
};
use crate::cache::HashCache;
use anyhow::{anyhow, ensure, Result};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, Metadata},
    io::{BufReader, Read, Seek, SeekFrom},
    panic::{catch_unwind, AssertUnwindSafe},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        Condvar, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use walkdir::WalkDir;

pub const QUICK_SAMPLE_BYTES: usize = 4096;

/// Total decoded-content memory all scan workers may hold at once.
#[cfg(any(target_os = "android", target_os = "ios"))]
const ANALYSIS_MEMORY_BUDGET: u64 = 512 * 1024 * 1024;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const ANALYSIS_MEMORY_BUDGET: u64 = 1536 * 1024 * 1024;

/// Exact-mode files below this size are cheaper to re-hash than to look up and store.
const MIN_CACHED_EXACT_BYTES: u64 = 64 * 1024;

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
    /// Differences that keep files apart in Standard mode.
    #[serde(default)]
    pub compare: CompareOptions,
    /// List several names of one physical file as duplicates of each other.
    #[serde(default)]
    pub include_hardlinks: bool,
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
            compare: CompareOptions::default(),
            include_hardlinks: false,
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
    pub(crate) fn raw_parts(&self) -> [u64; 5] {
        #[cfg(unix)]
        let (dev, ino) = (self.dev, self.ino);
        #[cfg(not(unix))]
        let (dev, ino) = (0, 0);
        [self.size, self.modified_raw, self.created_raw, dev, ino]
    }

    pub(crate) fn from_raw_parts(raw: [u64; 5]) -> Self {
        Self {
            size: raw[0],
            modified_raw: raw[1],
            created_raw: raw[2],
            #[cfg(unix)]
            dev: raw[3],
            #[cfg(unix)]
            ino: raw[4],
        }
    }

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
    /// See `FileAnalyzer::details`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Vec<String>>,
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
    /// Ids actually moved or deleted (cleanup reports only).
    pub removed: Vec<usize>,
}

#[derive(Debug, Default, Clone)]
pub struct ScanSession {
    pub roots: Vec<RootFolder>,
    pub report: ScanReport,
    pub mode: ScanMode,
    pub matching: Matching,
}

impl ScanSession {
    /// Drop removed files, and every group that no longer has anything left to clean up.
    pub fn forget(&mut self, removed: &HashSet<usize>) {
        let compare_mode = self.roots.iter().any(|r| r.protected);
        for group in &mut self.report.groups {
            group.retain(|item| !removed.contains(&item.id));
        }
        self.report
            .groups
            .retain(|group| bucket_valid(group, compare_mode, |p| p.protected));
    }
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

/// On Unix, removing one name of a file updates the change time seen through its other names. Clear
/// that part of the stamp (0 means "not compared") so the remaining names can still be cleaned up;
/// size, modification time, inode, and contents are checked as usual.
fn forget_link_changes(group: &mut [FileItem]) {
    if !cfg!(unix) {
        return;
    }
    let ids: Vec<_> = group.iter().map(|item| physical_file_id(&item.path)).collect();
    for (item, id) in group.iter_mut().zip(&ids) {
        if id.is_some() && ids.iter().filter(|other| *other == id).count() > 1 {
            item.stamp.created_raw = 0;
        }
    }
}

pub fn verify_file_item(item: &FileItem) -> Result<()> {
    let meta = fs::symlink_metadata(&item.path)?;
    ensure!(
        meta.is_file() && !meta.file_type().is_symlink(),
        "File is missing or became a link"
    );
    ensure!(item.path.canonicalize()? == item.path, "File path changed");
    let mut current = FileStamp::from_metadata(&meta)?;
    if item.stamp.created_raw == 0 {
        current.created_raw = 0;
    }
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
    hash_file_cancellable(path, &AtomicBool::new(false))
}

fn hash_file_cancellable(path: &Path, cancel: &AtomicBool) -> Result<blake3::Hash> {
    let mut reader = BufReader::with_capacity(64 * 1024, File::open(path)?);
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        ensure!(!cancel.load(SeqCst), "Stopped by user");
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize())
}

/// Third-party decoders may panic on malformed input; report that file instead of losing the scan.
fn catch_decoder_panic<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(work))
        .unwrap_or_else(|_| Err(anyhow!("File could not be decoded (malformed content)")))
}

/// Blocks workers while the files being decoded would exceed the shared memory budget.
struct MemoryGate {
    limit: u64,
    used: Mutex<u64>,
    freed: Condvar,
}

struct MemoryPermit<'a> {
    gate: &'a MemoryGate,
    amount: u64,
}

impl MemoryGate {
    fn new(limit: u64) -> Self {
        Self {
            limit,
            used: Mutex::new(0),
            freed: Condvar::new(),
        }
    }

    /// A single file larger than the whole budget is still allowed, but only on its own.
    fn acquire(&self, amount: u64) -> MemoryPermit<'_> {
        let amount = amount.min(self.limit);
        let mut used = self.used.lock().unwrap_or_else(|e| e.into_inner());
        while *used + amount > self.limit {
            used = self.freed.wait(used).unwrap_or_else(|e| e.into_inner());
        }
        *used += amount;
        MemoryPermit { gate: self, amount }
    }
}

impl Drop for MemoryPermit<'_> {
    fn drop(&mut self) {
        let mut used = self.gate.used.lock().unwrap_or_else(|e| e.into_inner());
        *used -= self.amount;
        self.gate.freed.notify_all();
    }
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

/// Re-read a file and confirm it still has the fingerprint recorded by the scan.
pub fn verify_content_unchanged(
    item: &FileItem,
    matching: &Matching,
    analyzer: &dyn FileAnalyzer,
) -> Result<()> {
    verify_file_item(item)?;
    let hash = if matching.exact_file {
        hash_file_streaming(&item.path)?
    } else {
        catch_decoder_panic(|| analyzer.analyze_standard(&item.path, &matching.compare))?.hash
    };
    ensure!(hash == item.hash, "File contents changed since scan");
    verify_file_item(item)
}

/// Re-verify both files using either exact bytes or the app's content analyzer.
pub fn verify_pair_identical(
    keep: &FileItem,
    candidate: &FileItem,
    matching: &Matching,
    analyzer: &dyn FileAnalyzer,
) -> Result<()> {
    if matching.exact_file {
        return verify_pair_bytes_identical(keep, candidate);
    }
    ensure!(keep.hash == candidate.hash, "File contents differ");
    verify_content_unchanged(keep, matching, analyzer)?;
    verify_content_unchanged(candidate, matching, analyzer)?;
    verify_file_item(keep)
}

struct DiscoveredFile {
    path: PathBuf,
    rank: usize,
    protected: bool,
    size: u64,
}

struct ReadContext<'a> {
    matching: &'a Matching,
    cache_key: &'a str,
    analyzer: &'a dyn FileAnalyzer,
    next_id: &'a AtomicUsize,
    cancel: &'a AtomicBool,
    cache: Option<&'a HashCache>,
    gate: MemoryGate,
}

fn fingerprint(
    path: &Path,
    meta: &Metadata,
    stamp: &FileStamp,
    ctx: &ReadContext<'_>,
) -> Result<AnalyzedFile> {
    let cache = ctx
        .cache
        .filter(|_| !ctx.matching.exact_file || stamp.size >= MIN_CACHED_EXACT_BYTES);
    if let Some((hash, metrics)) = cache.and_then(|c| c.lookup(ctx.cache_key, path, stamp)) {
        return Ok(AnalyzedFile { hash, metrics });
    }

    let analyzed = if ctx.matching.exact_file {
        AnalyzedFile {
            hash: hash_file_cancellable(path, ctx.cancel)?,
            metrics: FileMetrics::default(),
        }
    } else {
        catch_decoder_panic(|| {
            let _permit = ctx.gate.acquire(ctx.analyzer.estimated_memory(path));
            ctx.analyzer.analyze_standard(path, &ctx.matching.compare)
        })?
    };

    // A file written moments ago could change again without its timestamp moving, so skip it.
    let settled = meta
        .modified()
        .ok()
        .and_then(|m| SystemTime::now().duration_since(m).ok())
        .is_some_and(|age| age > Duration::from_secs(3));
    if let (Some(cache), true) = (cache, settled) {
        cache.store(ctx.cache_key, path, *stamp, analyzed.hash, analyzed.metrics);
    }
    Ok(analyzed)
}

fn read_single(item: &DiscoveredFile, ctx: &ReadContext<'_>) -> Result<FileItem> {
    let meta = fs::symlink_metadata(&item.path)?;
    ensure!(
        meta.is_file() && !meta.file_type().is_symlink(),
        "Unexpected link or non-file"
    );
    let canonical = item.path.canonicalize()?;
    ensure!(canonical == item.path, "File path resolves outside root");

    let stamp = FileStamp::from_metadata(&meta)?;
    let analyzed = fingerprint(&item.path, &meta, &stamp, ctx)?;
    let modified = system_time_millis(meta.modified()?);
    let created = meta.created().map(system_time_millis).unwrap_or(modified);
    let name = item
        .path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| anyhow!("Missing filename"))?;

    let entry = FileItem {
        id: ctx.next_id.fetch_add(1, SeqCst),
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
        details: None,
        stamp,
        hash: analyzed.hash,
    };
    verify_file_item(&entry)?;
    Ok(entry)
}

/// System folders whose contents are already deleted or belong to the OS. Never scanned, even with
/// "include hidden files": keeping a recycled copy and removing the real one would lose the file.
fn is_system_trash_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "$recycle.bin" | "recycler" | "system volume information" | ".trash" | ".trashes"
    ) || lower.starts_with(".trash-")
        || lower.starts_with(".trashed-")
}

fn is_hidden_entry(entry: &walkdir::DirEntry) -> bool {
    if entry.file_name().to_string_lossy().starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        if let Ok(meta) = entry.metadata() {
            return meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0;
        }
    }
    false
}

/// The folder the user picked (depth 0) is always scanned.
fn should_visit(entry: &walkdir::DirEntry, include_hidden: bool) -> bool {
    entry.depth() == 0
        || (!is_system_trash_name(&entry.file_name().to_string_lossy())
            && (include_hidden || !is_hidden_entry(entry)))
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
    scan_folders_cached(roots, options, analyzer, progress, None)
}

pub fn scan_folders_cached(
    roots: Vec<RootFolder>,
    options: &ScanOptions,
    analyzer: &dyn FileAnalyzer,
    progress: &ScanProgress<'_>,
    cache: Option<&HashCache>,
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
            .filter_entry(|e| should_visit(e, options.include_hidden))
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

    let matching = Matching {
        exact_file,
        compare: options.compare.clone(),
    };
    let ctx = ReadContext {
        matching: &matching,
        cache_key: &matching.cache_key(),
        analyzer,
        next_id: progress.next_id,
        cancel: progress.cancel,
        cache,
        gate: MemoryGate::new(ANALYSIS_MEMORY_BUDGET),
    };
    let results: Vec<(usize, Result<FileItem>)> = work_items
        .par_iter()
        .enumerate()
        .map(|(idx, item)| {
            if progress.cancelled() {
                return (idx, Err(anyhow!("Scan cancelled")));
            }
            let res = read_single(item, &ctx);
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

    // Final stage: drop files edited mid-scan and hardlinks to the same data, then read metadata.
    // Contents were fingerprinted moments ago with BLAKE3; cleanup re-reads them before removing.
    let candidates: Vec<Vec<FileItem>> = buckets
        .into_values()
        .filter(|group| bucket_valid(group, compare_mode, |p| p.protected))
        .collect();

    progress.set_phase("Verifying matches");
    progress.total.store(candidates.len(), SeqCst);
    progress.done.store(0, SeqCst);

    let finished: Vec<(Vec<FileItem>, Vec<String>)> = candidates
        .into_par_iter()
        .map(|mut group| {
            let mut errors = Vec::new();
            if progress.cancelled() {
                return (Vec::new(), errors);
            }
            group.sort_by_cached_key(|p| (!p.protected, p.rank, p.path.clone()));
            group.retain(|item| match verify_file_item(item) {
                Ok(()) => true,
                Err(err) => {
                    errors.push(format!("{} — {err}", strip_verbatim_prefix(&item.path)));
                    false
                }
            });

            if options.include_hardlinks {
                forget_link_changes(&mut group);
            } else if analyzer.exclude_hardlinks() {
                let mut seen_phys = HashSet::new();
                group.retain(|item| match physical_file_id(&item.path) {
                    Some(pid) => seen_phys.insert(pid),
                    None => true,
                });
            }

            if !bucket_valid(&group, compare_mode, |p| p.protected) {
                group.clear();
            }
            if exact_file {
                for item in &mut group {
                    let metrics = catch_decoder_panic(|| Ok(analyzer.read_metrics(&item.path)))
                        .unwrap_or_default();
                    item.width = metrics.width;
                    item.height = metrics.height;
                    item.frames = metrics.frames.max(1);
                }
            } else {
                for item in &mut group {
                    let _permit = ctx.gate.acquire(analyzer.estimated_memory(&item.path));
                    item.details =
                        catch_decoder_panic(|| Ok(analyzer.details(&item.path))).unwrap_or_default();
                }
            }
            progress.done.fetch_add(1, SeqCst);
            (group, errors)
        })
        .collect();
    for (group, errors) in finished {
        report.errors.extend(errors);
        if !group.is_empty() {
            report.groups.push(group);
        }
    }
    report
        .groups
        .sort_by(|a, b| (a[0].rank, &a[0].path).cmp(&(b[0].rank, &b[0].path)));

    ensure!(!progress.cancelled(), "Scan cancelled");
    Ok(ScanSession {
        roots,
        report,
        mode: options.mode,
        matching,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyzer::DefaultExactFileAnalyzer;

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

    #[test]
    fn never_scans_recycle_bin_and_honours_windows_hidden_attribute() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        let bin = root.join("$RECYCLE.BIN").join("S-1-5-21-1");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(root.join(".Trash-1000")).unwrap();
        fs::write(bin.join("$RABC123.jpg"), b"same bytes").unwrap();
        fs::write(root.join(".Trash-1000").join("b.jpg"), b"same bytes").unwrap();
        fs::write(root.join("photo.jpg"), b"same bytes").unwrap();
        let hidden = root.join("secret.jpg");
        fs::write(&hidden, b"same bytes").unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("attrib")
            .arg("+h")
            .arg(&hidden)
            .status()
            .unwrap()
            .success());
        #[cfg(not(windows))]
        fs::rename(&hidden, root.join(".secret.jpg")).unwrap();

        let visible = run_exact_scan(root.clone(), ScanOptions::default());
        assert_eq!(visible.report.count, 1);
        let all = run_exact_scan(
            root,
            ScanOptions {
                include_hidden: true,
                ..ScanOptions::default()
            },
        );
        assert_eq!(all.report.count, 2, "trash folders stay excluded");
    }

    struct PanickyAnalyzer;
    impl FileAnalyzer for PanickyAnalyzer {
        fn accepts_path(&self, _: &Path, _: &[String]) -> bool {
            true
        }
        fn analyze_standard(&self, path: &Path, _: &CompareOptions) -> Result<AnalyzedFile> {
            let bytes = fs::read(path)?;
            assert!(bytes != b"boom", "simulated decoder bug");
            Ok(AnalyzedFile {
                hash: blake3::hash(&bytes),
                metrics: FileMetrics::default(),
            })
        }
        fn estimated_memory(&self, _: &Path) -> u64 {
            u64::MAX
        }
        fn details(&self, path: &Path) -> Option<Vec<String>> {
            assert!(!path.ends_with("a"), "simulated tag reader bug");
            Some(vec!["Title".to_string()])
        }
    }

    fn run_with(
        root: PathBuf,
        analyzer: &dyn FileAnalyzer,
        options: ScanOptions,
        cache: Option<&HashCache>,
    ) -> ScanSession {
        let (cancel, done, total) = (
            AtomicBool::new(false),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        );
        let phase = Mutex::new(String::new());
        let next_id = AtomicUsize::new(1);
        let progress = ScanProgress {
            cancel: &cancel,
            done: &done,
            total: &total,
            phase: &phase,
            next_id: &next_id,
            finding_label: "",
            analyzing_label: "",
        };
        let roots = vec![RootFolder {
            path: root,
            protected: false,
        }];
        scan_folders_cached(roots, &options, analyzer, &progress, cache).unwrap()
    }

    #[test]
    fn decoder_panic_and_oversized_files_only_affect_that_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("r");
        fs::create_dir_all(&root).unwrap();
        for (name, body) in [("a", "same"), ("b", "same"), ("c", "boom"), ("d", "other")] {
            fs::write(root.join(name), body).unwrap();
        }
        let session = run_with(root, &PanickyAnalyzer, ScanOptions::default(), None);
        assert_eq!(session.report.groups.len(), 1);
        assert_eq!(session.report.groups[0].len(), 2);
        assert_eq!(session.report.errors.len(), 1);
        let details: Vec<_> = session.report.groups[0].iter().map(|f| f.details.clone()).collect();
        assert_eq!(details, [None, Some(vec!["Title".to_string()])]);
    }

    #[test]
    fn cache_skips_unchanged_files_and_notices_edits() {
        use std::sync::atomic::AtomicUsize as Counter;
        struct Counting(Counter);
        impl FileAnalyzer for Counting {
            fn accepts_path(&self, _: &Path, _: &[String]) -> bool {
                true
            }
            fn analyze_standard(&self, path: &Path, _: &CompareOptions) -> Result<AnalyzedFile> {
                self.0.fetch_add(1, SeqCst);
                Ok(AnalyzedFile {
                    hash: blake3::hash(&fs::read(path)?),
                    metrics: FileMetrics::default(),
                })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("r");
        fs::create_dir_all(&root).unwrap();
        let old = SystemTime::now() - Duration::from_secs(3600);
        for name in ["a", "b", "c"] {
            fs::write(root.join(name), b"same").unwrap();
            let f = fs::OpenOptions::new().write(true).open(root.join(name)).unwrap();
            f.set_modified(old).unwrap();
        }
        let analyzer = Counting(Counter::new(0));
        let cache = HashCache::load(dir.path().join("cache"), "t");
        let scan = || run_with(root.clone(), &analyzer, ScanOptions::default(), Some(&cache));
        assert_eq!(scan().report.groups[0].len(), 3);
        assert_eq!(analyzer.0.load(SeqCst), 3);
        assert_eq!(scan().report.groups[0].len(), 3);
        assert_eq!(analyzer.0.load(SeqCst), 3, "second scan must be served from cache");

        fs::write(root.join("c"), b"diff").unwrap();
        assert_eq!(scan().report.groups[0].len(), 2);
        assert_eq!(analyzer.0.load(SeqCst), 4);
    }

    #[test]
    fn forget_keeps_only_groups_that_still_have_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("r");
        fs::create_dir_all(&root).unwrap();
        for name in ["a1", "a2", "a3"] {
            fs::write(root.join(name), b"aaaa").unwrap();
        }
        for name in ["b1", "b2"] {
            fs::write(root.join(name), b"bbbbbb").unwrap();
        }
        let mut session = run_exact_scan(root, ScanOptions::default());
        let removed: HashSet<usize> = session
            .report
            .groups
            .iter()
            .map(|g| g.last().unwrap().id)
            .collect();
        session.forget(&removed);
        assert_eq!(session.report.groups.len(), 1);
        assert_eq!(session.report.groups[0].len(), 2);
    }

    /// Lower-cases text unless `case` is compared.
    struct CaseAnalyzer(AtomicUsize);
    impl FileAnalyzer for CaseAnalyzer {
        fn accepts_path(&self, _: &Path, _: &[String]) -> bool {
            true
        }
        fn analyze_standard(&self, path: &Path, compare: &CompareOptions) -> Result<AnalyzedFile> {
            self.0.fetch_add(1, SeqCst);
            let text = fs::read_to_string(path)?;
            let hash = blake3::hash(text.to_lowercase().as_bytes());
            let extras: Vec<_> = compare
                .has("case")
                .then(|| ("case", blake3::hash(text.as_bytes())))
                .into_iter()
                .collect();
            Ok(AnalyzedFile {
                hash: CompareOptions::extend_hash(hash, &extras),
                metrics: FileMetrics::default(),
            })
        }
    }

    #[test]
    fn compared_differences_split_groups_in_scan_cache_and_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("r");
        fs::create_dir_all(&root).unwrap();
        for (name, body) in [("a", "Text"), ("b", "text"), ("c", "text")] {
            fs::write(root.join(name), body).unwrap();
            let f = fs::OpenOptions::new().write(true).open(root.join(name)).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_secs(3600)).unwrap();
        }
        let analyzer = CaseAnalyzer(AtomicUsize::new(0));
        let file = dir.path().join("cache");
        let scan = |compare: &[&str]| {
            let cache = HashCache::load(file.clone(), "t");
            let options = ScanOptions {
                compare: CompareOptions::new(compare),
                ..ScanOptions::default()
            };
            let session = run_with(root.clone(), &analyzer, options, Some(&cache));
            cache.save().unwrap();
            session
        };
        // Changing the setting must never reuse fingerprints made with the other one.
        assert_eq!(scan(&[]).report.groups[0].len(), 3);
        let strict = scan(&["case"]);
        assert_eq!(strict.report.groups[0].len(), 2);
        assert_eq!(analyzer.0.load(SeqCst), 6);
        assert_eq!(scan(&[]).report.groups[0].len(), 3);
        assert_eq!(scan(&["case"]).report.groups[0].len(), 2);
        assert_eq!(analyzer.0.load(SeqCst), 6, "both variants stay cached");

        let group = &strict.report.groups[0];
        verify_pair_identical(&group[0], &group[1], &strict.matching, &analyzer).unwrap();
        let other = Matching::default();
        assert!(verify_pair_identical(&group[0], &group[1], &other, &analyzer).is_err());

        assert_eq!(CompareOptions::new(&["case", "bad\tname", ""]), strict.matching.compare);
    }
}
