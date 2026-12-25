use crate::analyzer::{FileAnalyzer, Matching};
use crate::scanner::{
    paths_are_separate, strip_verbatim_prefix, verify_content_unchanged, verify_file_item,
    verify_pair_identical, FileItem, RootFolder, ScanReport, ScanSession,
};
use anyhow::{anyhow, ensure, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CleanupAction {
    Trash,
    Permanent,
    Folder { path: PathBuf },
}

pub struct CleanProgress<'a> {
    pub cancel: &'a AtomicBool,
    pub done: &'a AtomicUsize,
    pub total: &'a AtomicUsize,
    pub phase: &'a std::sync::Mutex<String>,
}

impl<'a> CleanProgress<'a> {
    fn set_phase(&self, label: &str) {
        if let Ok(mut p) = self.phase.lock() {
            *p = label.to_string();
        }
    }
}

fn next_available_destination(dest_dir: &Path, source_path: &Path) -> Result<PathBuf> {
    let file_name = source_path
        .file_name()
        .ok_or_else(|| anyhow!("Source path has no filename"))?;
    let candidate = dest_dir.join(file_name);
    if !candidate.try_exists()? {
        return Ok(candidate);
    }

    let stem = source_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = source_path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();

    for index in 1..100_000u32 {
        let numbered = dest_dir.join(format!("{stem} ({index}){ext}"));
        if !numbered.try_exists()? {
            return Ok(numbered);
        }
    }
    Err(anyhow!("Too many filename collisions in destination"))
}

fn move_to_folder(
    source: &FileItem,
    keep: &FileItem,
    dest_dir: &Path,
    cancel: &AtomicBool,
) -> Result<()> {
    ensure!(dest_dir.canonicalize()? == dest_dir, "Destination folder changed");
    let target = next_available_destination(dest_dir, &source.path)?;

    match fs::rename(&source.path, &target) {
        Ok(()) => return Ok(()),
        Err(err) => {
            let is_cross_device = err.kind() == io::ErrorKind::CrossesDevices || {
                #[cfg(windows)]
                {
                    err.raw_os_error() == Some(17)
                }
                #[cfg(unix)]
                {
                    err.raw_os_error() == Some(18)
                }
                #[cfg(not(any(windows, unix)))]
                {
                    false
                }
            };
            if !is_cross_device {
                return Err(err.into());
            }
        }
    }

    let mut temp = tempfile::NamedTempFile::new_in(dest_dir)?;
    let mut reader = fs::File::open(&source.path)?;
    let copied = io::copy(&mut reader, &mut temp)?;
    ensure!(copied == source.size, "Incomplete copy to destination");
    temp.as_file().sync_all()?;

    verify_file_item(source)?;
    verify_file_item(keep)?;
    ensure!(!cancel.load(SeqCst), "Stopped by user");

    temp.persist_noclobber(&target)
        .map_err(|e| anyhow!("Could not publish copied file: {}", e.error))?;
    verify_file_item(source)?;
    verify_file_item(keep)?;
    fs::remove_file(&source.path)?;
    Ok(())
}

fn prune_empty_subfolders(start_dir: Option<&Path>, root_path: &Path) {
    let mut current = start_dir;
    while let Some(dir) = current {
        if dir == root_path || !dir.starts_with(root_path) {
            break;
        }
        match dir.canonicalize() {
            Ok(canon) if canon == dir => {}
            _ => break,
        }
        if fs::remove_dir(dir).is_err() {
            break;
        }
        current = dir.parent();
    }
}

enum ResolvedAction {
    Trash,
    Permanent,
    Folder(PathBuf),
}

/// Verifies victims against their keeper, reading each keeper's contents only once per cleanup.
#[derive(Default)]
struct PairVerifier {
    verified_keeper: Option<usize>,
}

impl PairVerifier {
    fn check(
        &mut self,
        keep: &FileItem,
        source: &FileItem,
        matching: &Matching,
        analyzer: &dyn FileAnalyzer,
    ) -> Result<()> {
        if self.verified_keeper == Some(keep.id) {
            ensure!(keep.hash == source.hash, "File contents differ");
            verify_content_unchanged(source, matching, analyzer)?;
            return verify_file_item(keep);
        }
        verify_pair_identical(keep, source, matching, analyzer)?;
        self.verified_keeper = Some(keep.id);
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
fn move_single_file(
    verifier: &mut PairVerifier,
    source: &FileItem,
    keep: &FileItem,
    root: &RootFolder,
    action: &ResolvedAction,
    prune_empty: bool,
    matching: &Matching,
    analyzer: &dyn FileAnalyzer,
    cancel: &AtomicBool,
) -> Result<()> {
    ensure!(
        !root.protected && !source.protected && source.path.starts_with(&root.path),
        "Refusing to remove protected file"
    );
    verifier.check(keep, source, matching, analyzer)?;
    ensure!(!cancel.load(SeqCst), "Stopped by user");

    match action {
        ResolvedAction::Folder(dest_dir) => move_to_folder(source, keep, dest_dir, cancel)?,
        ResolvedAction::Trash => {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                trash::delete(&source.path)?;
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                return Err(anyhow!(
                    "System trash is unavailable on mobile; choose Delete or Folder"
                ));
            }
        }
        ResolvedAction::Permanent => fs::remove_file(&source.path)?,
    }

    if prune_empty {
        prune_empty_subfolders(source.path.parent(), &root.path);
    }
    Ok(())
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct VerifiedCleanupTargets {
    /// Ids matching `paths` one to one.
    pub ids: Vec<usize>,
    pub paths: Vec<String>,
    pub errors: Vec<String>,
}

fn build_cleanup_plan<'a>(
    session: &'a ScanSession,
    selected_ids: &HashSet<usize>,
) -> Result<Vec<(&'a FileItem, &'a FileItem)>> {
    let mut plan: Vec<(&FileItem, &FileItem)> = Vec::new();
    for group in &session.report.groups {
        let victims: Vec<&FileItem> = group
            .iter()
            .filter(|p| selected_ids.contains(&p.id))
            .collect();
        if victims.is_empty() {
            continue;
        }
        ensure!(
            victims.iter().all(|p| !p.protected),
            "Protected reference files cannot be removed"
        );
        let keeper = group
            .iter()
            .find(|p| p.protected)
            .or_else(|| group.iter().find(|p| !selected_ids.contains(&p.id)))
            .ok_or_else(|| anyhow!("Keep at least one copy in every group"))?;
        for victim in victims {
            plan.push((victim, keeper));
        }
    }

    ensure!(
        !plan.is_empty() && plan.len() == selected_ids.len(),
        "Selection does not match current scan results"
    );
    Ok(plan)
}

pub fn verify_cleanup_targets(
    session: &ScanSession,
    selected_ids: HashSet<usize>,
    analyzer: &dyn FileAnalyzer,
    progress: &CleanProgress<'_>,
) -> Result<VerifiedCleanupTargets> {
    let plan = build_cleanup_plan(session, &selected_ids)?;

    progress.set_phase("Verifying matches");
    progress.total.store(plan.len(), SeqCst);
    progress.done.store(0, SeqCst);

    let mut verified = VerifiedCleanupTargets::default();
    let mut verifier = PairVerifier::default();
    for (source, keep) in plan {
        if progress.cancel.load(SeqCst) {
            verified.errors.push("Stopped by user".to_string());
            break;
        }
        let root = &session.roots[source.rank];
        let check = (|| -> Result<()> {
            ensure!(
                !root.protected && !source.protected && source.path.starts_with(&root.path),
                "Refusing to remove protected file"
            );
            verifier.check(keep, source, &session.matching, analyzer)
        })();
        match check {
            Ok(()) => {
                verified.ids.push(source.id);
                verified.paths.push(strip_verbatim_prefix(&source.path));
            }
            Err(err) => verified.errors.push(format!(
                "{} — {err}",
                strip_verbatim_prefix(&source.path)
            )),
        }
        progress.done.fetch_add(1, SeqCst);
    }

    Ok(verified)
}

pub fn execute_cleanup(
    session: &ScanSession,
    selected_ids: HashSet<usize>,
    action: CleanupAction,
    prune_empty: bool,
    analyzer: &dyn FileAnalyzer,
    progress: &CleanProgress<'_>,
) -> Result<ScanReport> {
    let resolved = match action {
        CleanupAction::Trash => ResolvedAction::Trash,
        CleanupAction::Permanent => ResolvedAction::Permanent,
        CleanupAction::Folder { path } => {
            let dest = path
                .canonicalize()
                .map_err(|e| anyhow!("Destination unavailable: {e}"))?;
            ensure!(dest.is_dir(), "Destination is not a folder");
            ensure!(
                session
                    .roots
                    .iter()
                    .all(|r| paths_are_separate(&dest, &r.path)),
                "Choose a folder separate from all scan folders"
            );
            ResolvedAction::Folder(dest)
        }
    };

    let plan = build_cleanup_plan(session, &selected_ids)?;

    progress.set_phase("Removing duplicates");
    progress.total.store(plan.len(), SeqCst);
    progress.done.store(0, SeqCst);

    let mut result = ScanReport::default();
    let mut verifier = PairVerifier::default();
    for (source, keep) in plan {
        if progress.cancel.load(SeqCst) {
            result.errors.push("Stopped by user".to_string());
            break;
        }
        let root = &session.roots[source.rank];
        match move_single_file(
            &mut verifier,
            source,
            keep,
            root,
            &resolved,
            prune_empty,
            &session.matching,
            analyzer,
            progress.cancel,
        ) {
            Ok(()) => {
                result.count += 1;
                result.removed.push(source.id);
            }
            Err(err) => result
                .errors
                .push(format!("{} — {err}", strip_verbatim_prefix(&source.path))),
        }
        progress.done.fetch_add(1, SeqCst);
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analyzer::DefaultExactFileAnalyzer;
    use crate::scanner::{scan_folders, ScanOptions, ScanProgress};
    use std::sync::Mutex;

    fn make_scan_progress<'a>(
        cancel: &'a AtomicBool,
        done: &'a AtomicUsize,
        total: &'a AtomicUsize,
        phase: &'a Mutex<String>,
        next_id: &'a AtomicUsize,
    ) -> ScanProgress<'a> {
        ScanProgress {
            cancel,
            done,
            total,
            phase,
            next_id,
            finding_label: "Finding files",
            analyzing_label: "Hashing files",
        }
    }

    #[test]
    fn protects_reference_skips_changed_handles_collisions_and_prunes() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let ref_dir = tmp.path().join("reference");
        let target_dir = tmp.path().join("target");
        let sub_dir = target_dir.join("sub");
        let dest_dir = tmp.path().join("dest");
        fs::create_dir_all(&ref_dir)?;
        fs::create_dir_all(&sub_dir)?;
        fs::create_dir_all(&dest_dir)?;

        let payload = b"identical binary payload 1234567890";
        fs::write(ref_dir.join("42.bin"), payload)?;
        fs::write(sub_dir.join("24.bin"), payload)?;
        fs::write(target_dir.join("changed.bin"), payload)?;
        fs::write(dest_dir.join("24.bin"), b"existing file")?;

        let cancel = AtomicBool::new(false);
        let done = AtomicUsize::new(0);
        let total = AtomicUsize::new(0);
        let phase = Mutex::new(String::new());
        let next_id = AtomicUsize::new(1);

        let session = scan_folders(
            vec![
                RootFolder {
                    path: ref_dir.clone(),
                    protected: true,
                },
                RootFolder {
                    path: target_dir.clone(),
                    protected: false,
                },
            ],
            &ScanOptions::default(),
            &DefaultExactFileAnalyzer,
            &make_scan_progress(&cancel, &done, &total, &phase, &next_id),
        )?;

        assert_eq!(session.report.groups.len(), 1);
        let group = &session.report.groups[0];
        let protected = group.iter().find(|p| p.protected).unwrap();
        let copy = group.iter().find(|p| p.name == "24.bin").unwrap();
        let changed = group.iter().find(|p| p.name == "changed.bin").unwrap();

        let clean_progress = CleanProgress {
            cancel: &cancel,
            done: &done,
            total: &total,
            phase: &phase,
        };

        assert!(execute_cleanup(
            &session,
            HashSet::from([protected.id]),
            CleanupAction::Folder {
                path: dest_dir.clone()
            },
            false,
            &DefaultExactFileAnalyzer,
            &clean_progress
        )
        .is_err());

        fs::write(&changed.path, b"modified after scan")?;
        let report = execute_cleanup(
            &session,
            HashSet::from([copy.id, changed.id]),
            CleanupAction::Folder {
                path: dest_dir.clone(),
            },
            true,
            &DefaultExactFileAnalyzer,
            &clean_progress,
        )?;

        assert_eq!(report.count, 1);
        assert_eq!(report.errors.len(), 1);
        assert!(ref_dir.join("42.bin").exists());
        assert!(changed.path.exists());
        assert!(!sub_dir.exists(), "empty subfolder should be pruned");
        assert_eq!(fs::read(dest_dir.join("24.bin"))?, b"existing file");
        assert!(dest_dir.join("24 (1).bin").exists());
        Ok(())
    }

    #[test]
    fn permanent_delete_and_verify_targets_skip_changed() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let ref_dir = tmp.path().join("reference");
        let target_dir = tmp.path().join("target");
        fs::create_dir_all(&ref_dir)?;
        fs::create_dir_all(&target_dir)?;

        let payload = b"delete test payload";
        fs::write(ref_dir.join("ref.dat"), payload)?;
        fs::write(target_dir.join("dup.dat"), payload)?;
        fs::write(target_dir.join("edited.dat"), payload)?;

        let cancel = AtomicBool::new(false);
        let done = AtomicUsize::new(0);
        let total = AtomicUsize::new(0);
        let phase = Mutex::new(String::new());
        let next_id = AtomicUsize::new(1);

        let session = scan_folders(
            vec![
                RootFolder {
                    path: ref_dir.clone(),
                    protected: true,
                },
                RootFolder {
                    path: target_dir.clone(),
                    protected: false,
                },
            ],
            &ScanOptions::default(),
            &DefaultExactFileAnalyzer,
            &make_scan_progress(&cancel, &done, &total, &phase, &next_id),
        )?;

        let group = &session.report.groups[0];
        let dup = group.iter().find(|p| p.name == "dup.dat").unwrap();
        let edited = group.iter().find(|p| p.name == "edited.dat").unwrap();
        let clean_progress = CleanProgress {
            cancel: &cancel,
            done: &done,
            total: &total,
            phase: &phase,
        };

        fs::write(&edited.path, b"changed")?;
        let verified = verify_cleanup_targets(
            &session,
            HashSet::from([dup.id, edited.id]),
            &DefaultExactFileAnalyzer,
            &clean_progress,
        )?;
        assert_eq!(verified.paths.len(), 1);
        assert_eq!(verified.errors.len(), 1);

        let report = execute_cleanup(
            &session,
            HashSet::from([dup.id, edited.id]),
            CleanupAction::Permanent,
            false,
            &DefaultExactFileAnalyzer,
            &clean_progress,
        )?;
        assert_eq!(report.count, 1);
        assert_eq!(report.removed, vec![dup.id]);
        assert_eq!(report.errors.len(), 1);
        assert!(ref_dir.join("ref.dat").exists());
        assert!(!dup.path.exists());
        assert!(edited.path.exists());
        Ok(())
    }

    #[test]
    fn hard_links_are_listed_on_request_and_every_extra_name_can_go() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("links");
        fs::create_dir_all(&root)?;
        fs::write(root.join("a"), b"one file, three names")?;
        fs::hard_link(root.join("a"), root.join("b"))?;
        fs::hard_link(root.join("a"), root.join("c"))?;

        let state = (AtomicBool::new(false), AtomicUsize::new(0), AtomicUsize::new(0));
        let phase = std::sync::Mutex::new(String::new());
        let next_id = AtomicUsize::new(1);
        let options = ScanOptions {
            include_hardlinks: true,
            ..ScanOptions::default()
        };
        let session = scan_folders(
            vec![RootFolder { path: root.clone(), protected: false }],
            &options,
            &DefaultExactFileAnalyzer,
            &make_scan_progress(&state.0, &state.1, &state.2, &phase, &next_id),
        )?;
        let group = &session.report.groups[0];
        assert_eq!(group.len(), 3);

        let progress = CleanProgress { cancel: &state.0, done: &state.1, total: &state.2, phase: &phase };
        let selected = group[1..].iter().map(|item| item.id).collect();
        let report = execute_cleanup(
            &session,
            selected,
            CleanupAction::Permanent,
            false,
            &DefaultExactFileAnalyzer,
            &progress,
        )?;
        assert_eq!((report.removed.len(), report.errors.len()), (2, 0));
        assert_eq!(fs::read(&group[0].path)?, b"one file, three names");
        Ok(())
    }
}
