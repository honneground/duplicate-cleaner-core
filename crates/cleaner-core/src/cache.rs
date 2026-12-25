//! Persistent content-fingerprint cache so unchanged files are not re-read on every scan.
//!
//! A hit only ever influences which files are *shown* as duplicates. Cleanup always re-reads the
//! real file contents before anything is moved or deleted (see `cleaner::execute_cleanup`).

use crate::analyzer::FileMetrics;
use crate::scanner::FileStamp;
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

const HEADER: &str = "duplicate-cleaner-hash-cache 1";
const MAX_ENTRIES: usize = 200_000;

struct Entry {
    stamp: FileStamp,
    hash: blake3::Hash,
    metrics: FileMetrics,
    used: bool,
}

pub struct HashCache {
    file: PathBuf,
    tag: String,
    entries: Mutex<HashMap<(String, String), Entry>>,
}

/// Paths that are not valid UTF-8 or contain line breaks are simply never cached.
fn cacheable_path(path: &Path) -> Option<&str> {
    path.to_str().filter(|p| !p.contains(['\n', '\r']))
}

fn parse_line(line: &str) -> Option<((String, String), Entry)> {
    let mut parts = line.splitn(10, '\t');
    let matching = parts.next()?.to_string();
    let hash = blake3::Hash::from_hex(parts.next()?).ok()?;
    let mut num = || parts.next()?.parse::<u64>().ok();
    let raw = [num()?, num()?, num()?, num()?, num()?];
    let (width, height) = parts.next()?.split_once('x')?;
    let metrics = FileMetrics {
        width: width.parse().ok()?,
        height: height.parse().ok()?,
        frames: parts.next()?.parse().ok()?,
    };
    let path = parts.next()?;
    if path.is_empty() {
        return None;
    }
    Some((
        (matching, path.to_string()),
        Entry {
            stamp: FileStamp::from_raw_parts(raw),
            hash,
            metrics,
            used: false,
        },
    ))
}

impl HashCache {
    /// Load the cache, starting empty when it is missing, unreadable, or written with another `tag`
    /// (the tag must change whenever the fingerprint algorithm may have changed).
    pub fn load(file: PathBuf, tag: &str) -> Self {
        let mut entries = HashMap::new();
        if let Ok(handle) = fs::File::open(&file) {
            let mut lines = BufReader::new(handle).lines();
            let expected = format!("{HEADER} {tag}");
            if matches!(lines.next(), Some(Ok(first)) if first == expected) {
                for line in lines.map_while(|l| l.ok()) {
                    if let Some((key, entry)) = parse_line(&line) {
                        entries.insert(key, entry);
                    }
                }
            }
        }
        Self {
            file,
            tag: tag.to_string(),
            entries: Mutex::new(entries),
        }
    }

    pub fn lookup(
        &self,
        matching: &str,
        path: &Path,
        stamp: &FileStamp,
    ) -> Option<(blake3::Hash, FileMetrics)> {
        let key = (matching.to_string(), cacheable_path(path)?.to_string());
        let mut entries = self.entries.lock().ok()?;
        let entry = entries.get_mut(&key)?;
        if entry.stamp != *stamp {
            return None;
        }
        entry.used = true;
        Some((entry.hash, entry.metrics))
    }

    pub fn store(
        &self,
        matching: &str,
        path: &Path,
        stamp: FileStamp,
        hash: blake3::Hash,
        metrics: FileMetrics,
    ) {
        let Some(path) = cacheable_path(path) else {
            return;
        };
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert(
                (matching.to_string(), path.to_string()),
                Entry {
                    stamp,
                    hash,
                    metrics,
                    used: true,
                },
            );
        }
    }

    /// Atomically replace the cache file, keeping entries used by the latest scan first.
    pub fn save(&self) -> std::io::Result<()> {
        let Ok(entries) = self.entries.lock() else {
            return Ok(());
        };
        let dir = self.file.parent().unwrap_or_else(|| Path::new("."));
        fs::create_dir_all(dir)?;
        let temp = tempfile::NamedTempFile::new_in(dir)?;
        {
            let mut out = BufWriter::new(temp.as_file());
            writeln!(out, "{HEADER} {}", self.tag)?;
            let used = entries.iter().filter(|(_, e)| e.used);
            let rest = entries.iter().filter(|(_, e)| !e.used);
            for ((matching, path), e) in used.chain(rest).take(MAX_ENTRIES) {
                write!(out, "{matching}\t{}", e.hash.to_hex())?;
                for value in e.stamp.raw_parts() {
                    write!(out, "\t{value}")?;
                }
                writeln!(
                    out,
                    "\t{}x{}\t{}\t{path}",
                    e.metrics.width, e.metrics.height, e.metrics.frames
                )?;
            }
            out.flush()?;
        }
        temp.persist(&self.file).map_err(|e| e.error)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_rejects_changed_stamp_or_tag() {
        let dir = tempfile::tempdir().unwrap();
        let sample = dir.path().join("照片 a.bin");
        fs::write(&sample, b"cached").unwrap();
        let stamp = FileStamp::from_metadata(&fs::symlink_metadata(&sample).unwrap()).unwrap();
        let hash = blake3::hash(b"cached");
        let file = dir.path().join("sub").join("cache.tsv");

        let cache = HashCache::load(file.clone(), "v1");
        assert!(cache.lookup("x", &sample, &stamp).is_none());
        let metrics = FileMetrics {
            width: 3,
            height: 4,
            frames: 2,
        };
        cache.store("x", &sample, stamp, hash, metrics);
        cache.save().unwrap();

        let again = HashCache::load(file.clone(), "v1");
        let (h, m) = again.lookup("x", &sample, &stamp).unwrap();
        assert_eq!((h, m.width, m.height, m.frames), (hash, 3, 4, 2));
        assert!(again.lookup("s", &sample, &stamp).is_none(), "modes must not mix");

        let changed = FileStamp {
            size: stamp.size + 1,
            ..stamp
        };
        assert!(again.lookup("x", &sample, &changed).is_none());
        assert!(HashCache::load(file.clone(), "v2").lookup("x", &sample, &stamp).is_none());

        fs::write(&file, b"garbage\n\xff\xfe").unwrap();
        assert!(HashCache::load(file, "v1").lookup("x", &sample, &stamp).is_none());
    }
}
