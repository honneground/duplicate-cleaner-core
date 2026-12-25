import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { CleanerAppConfig } from "./appConfig.ts";
import { ActivityView } from "./components/ActivityView.tsx";
import { FolderBrowserModal } from "./components/FolderBrowserModal.tsx";
import { FolderOpenIcon } from "./components/Icons.tsx";
import { LongList } from "./components/LongList.tsx";
import { Modal } from "./components/Modal.tsx";
import { NavRail, type NavDestination } from "./components/NavRail.tsx";
import { ResultsView } from "./components/ResultsView.tsx";
import { ScanView } from "./components/ScanView.tsx";
import { SegmentedControl } from "./components/SegmentedControl.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { Switch } from "./components/Switch.tsx";
import { byName, dropRemoved, pick, type KeepRuleConfig, type Photo } from "./rules.ts";
import {
  activityToText,
  addActivity,
  loadActivity,
  saveActivity,
  type ActivityEntry,
} from "./activityLog.ts";
import {
  availableMatchOptions,
  loadSettings,
  resolveExtensionFilters,
  saveSettings,
  type AppSettings,
  type CleanupMode,
} from "./settings.ts";
import {
  androidSupportsTrash,
  cancelAndroidSafOperation,
  copyAndroidText,
  getAndroidSafProgress,
  hasAndroidMediaCleanup,
  hasAndroidPhotoAccess,
  hasAndroidSafScanner,
  isAndroidAudioMediaStoreFolderPath,
  isAndroidMediaStoreFolderPath,
  isAndroidScopedStorage,
  notifyAndroidMediaScan,
  openAndroidFolder,
  openAndroidUrl,
  pickAndroidSafFolder,
  requestAndroidPhotoAccess,
  runAndroidMediaCleanup,
  runAndroidMediaMove,
  runAndroidSafCleanup,
  runAndroidSafMove,
  startAndroidSafScan,
} from "./androidBridge.ts";
import { pushBackHandler } from "./backStack.ts";
import { applyMaterialTheme, resolveIsDark } from "./theme.ts";
import { releasesUrlFor } from "./updates.ts";
import {
  addDroppedWebHandles,
  clearSavedWebDestination,
  configureWebEngine,
  getWebAudioObjectUrl,
  getWebCapabilities,
  getWebPreview,
  isTauriRuntime,
  loadSavedWebDestination,
  pickWebDestinationFolder,
  pickWebFolder,
  removeWebRoot,
  runWebCleanup,
  scanWebFolders,
} from "./webEngine.ts";
import {
  createDefaultPlatformInfo,
  formatBytes,
  formatPath,
  pathsOverlap,
  type AudioMetadata,
  type PlatformInfo,
  type ProgressSnapshot,
  type RootFolder,
  type ScanReport,
} from "./types.ts";

type HistoryEntry = {
  ids: Set<number>;
  rule: KeepRuleConfig;
};

type BrowserRequest = {
  title: string;
  initialPath?: string;
  suggestedFolders?: string[];
  allowNewPath?: boolean;
  helperNote?: string;
  validatePath?: (path: string) => string | null;
  onSelect: (path: string) => void;
};

function normalizeFolderKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

export function App({ config }: { config: CleanerAppConfig }) {
  const isWeb = !isTauriRuntime();
  const isSafOnlyApp = config.androidStorageMode === "saf";
  const isAudioMediaMode = config.androidStorageMode === "media_audio";
  const isValidMediaStorePath = (p: string) =>
    isAudioMediaMode ? isAndroidAudioMediaStoreFolderPath(p) : isAndroidMediaStoreFolderPath(p);
  const mediaRootError =
    config.androidMediaRootError ??
    (isAudioMediaMode
      ? "Destination must be inside Music/, Podcasts/, Audiobooks/, or Recordings/ (or enable SAF in Settings)."
      : "Destination must be inside Pictures/ or DCIM/ (or enable SAF in Settings).");
  const webCaps = useMemo(() => (isWeb ? getWebCapabilities() : null), [isWeb]);
  const webReadOnly = Boolean(isWeb && webCaps?.readOnly);
  const webCancelledRef = useRef(false);
  const revealedRef = useRef(false);
  const [deferredInstallPrompt, setDeferredInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    if (isWeb) configureWebEngine(config.slug);
  }, [isWeb, config.slug]);

  const [platform, setPlatform] = useState<PlatformInfo>(() =>
    isWeb && webCaps
      ? webCaps.platformInfo(config.appVersion)
      : createDefaultPlatformInfo(
          config.appVersion,
          config.defaultOs,
          config.defaultArch,
          config.defaultInstallKind
        )
  );
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings(config));
  const [isDark, setIsDark] = useState(() => resolveIsDark(loadSettings(config).themeMode));
  const [nav, setNav] = useState<NavDestination>("scan");

  const [roots, setRoots] = useState<RootFolder[]>([]);
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const [compare, setCompare] = useState(false);
  const [groups, setGroups] = useState<Photo[][] | null>(null);
  const [activity, setActivity] = useState<ActivityEntry[]>(() =>
    loadActivity(config.storagePrefix)
  );
  const [unseenErrors, setUnseenErrors] = useState(0);

  const [search, setSearch] = useState("");
  const [sort, setSort] = useState(0);
  const [rule, setRule] = useState<KeepRuleConfig>(() => loadSettings(config).defaultKeepRule);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [activePhoto, setActivePhoto] = useState<Photo>();
  const [preview, setPreview] = useState("");
  const [audioMeta, setAudioMeta] = useState<AudioMetadata | null>(null);
  const [audioSrc, setAudioSrc] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ProgressSnapshot>({ phase: "", done: 0, total: 0 });
  const lastWebProgress = useRef(0);
  // The web engine reports every single file; repainting that often would dominate the runtime.
  const setWebProgress = useCallback((next: ProgressSnapshot) => {
    const now = performance.now();
    if (next.done !== 0 && next.done !== next.total && now - lastWebProgress.current < 100) return;
    lastWebProgress.current = now;
    setProgress(next);
  }, []);
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);

  const [confirmState, setConfirmState] = useState<{
    mode: CleanupMode;
    folder: string | null;
    safUri: string | null;
    safLabel: string | null;
  } | null>(null);
  const [pruneEmpty, setPruneEmpty] = useState(false);
  const [browserReq, setBrowserReq] = useState<BrowserRequest | null>(null);
  const [storageGranted, setStorageGranted] = useState(() =>
    isSafOnlyApp ? true : hasAndroidPhotoAccess()
  );

  const releasesUrl = releasesUrlFor(config.repoSlug);
  const useAndroidSafMode = !isWeb && platform.is_mobile && isSafOnlyApp;

  const syncStoragePermission = useCallback(() => {
    if (isSafOnlyApp) {
      setStorageGranted(true);
      return;
    }
    setStorageGranted(hasAndroidPhotoAccess());
  }, [isSafOnlyApp]);

  const requestStorageAccess = useCallback(() => {
    if (!isSafOnlyApp) requestAndroidPhotoAccess();
  }, [isSafOnlyApp]);

  useEffect(() => {
    if (typeof window === "undefined" || isSafOnlyApp) return;
    const onPermEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ granted?: boolean }>).detail;
      if (typeof detail?.granted === "boolean") {
        setStorageGranted(detail.granted);
      } else {
        syncStoragePermission();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") syncStoragePermission();
    };
    window.addEventListener("android-storage-permission", onPermEvent);
    window.addEventListener("focus", syncStoragePermission);
    document.addEventListener("visibilitychange", onVisible);
    syncStoragePermission();
    return () => {
      window.removeEventListener("android-storage-permission", onPermEvent);
      window.removeEventListener("focus", syncStoragePermission);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [syncStoragePermission, isSafOnlyApp]);

  useEffect(() => {
    return pushBackHandler(() => {
      if (nav !== "scan") {
        setNav("scan");
        return true;
      }
      return false;
    });
  }, [nav]);

  useEffect(() => {
    if (!isWeb || webCaps?.isMobileBrowser || typeof window === "undefined") return;
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setDeferredInstallPrompt(null);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, [isWeb, webCaps?.isMobileBrowser]);

  useEffect(() => {
    if (isWeb || typeof window === "undefined") return;
    invoke<PlatformInfo>("get_platform_info")
      .then(setPlatform)
      .catch(() => {});
  }, [isWeb]);

  useEffect(() => {
    if (!isWeb || !webCaps?.supportsFileSystemAccess) return;
    let alive = true;
    configureWebEngine(config.slug);
    void loadSavedWebDestination().then((savedKey) => {
      if (!alive) return;
      setSettings((prev) =>
        prev.defaultDestination === savedKey
          ? prev
          : { ...prev, defaultDestination: savedKey }
      );
    });
    return () => {
      alive = false;
    };
  }, [isWeb, webCaps?.supportsFileSystemAccess, config.slug]);

  useEffect(() => {
    const syncNativeTheme = () => {
      const applied = applyMaterialTheme(settings.seedColor, settings.themeMode);
      setIsDark(applied.isDark);
      if ("__TAURI_INTERNALS__" in window && !platform.is_mobile) {
        const shouldReveal = !revealedRef.current;
        if (shouldReveal) revealedRef.current = true;
        invoke("set_window_theme", {
          mode: settings.themeMode,
          captionColor: applied.frameBgHex,
          textColor: applied.textHex,
        })
          .catch(() => {})
          .finally(() => {
            if (!shouldReveal) return;
            window.requestAnimationFrame(() => {
              window.requestAnimationFrame(() => {
                invoke("reveal_main_window").catch(() => {});
              });
            });
          });
      }
    };
    syncNativeTheme();
    saveSettings(config, settings);
    if (settings.themeMode !== "system") return;

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", syncNativeTheme);
    return () => mq.removeEventListener("change", syncNativeTheme);
  }, [settings, platform.is_mobile, config]);

  const showNotice = useCallback((message: string) => {
    setNotice({ text: message, isError: false });
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 4500);
  }, []);

  const logActivity = useCallback(
    (entry: { title: string; items?: string[]; errors?: string[] }) => {
      setActivity((prev) => addActivity(prev, entry));
      setUnseenErrors(entry.errors?.length ?? 0);
    },
    []
  );

  useEffect(() => {
    saveActivity(config.storagePrefix, activity);
  }, [activity, config.storagePrefix]);

  /** Failures stay on screen until dismissed and are kept in Activity. */
  const reportError = useCallback(
    (title: string, err: unknown) => {
      const text = err instanceof Error ? err.message : String(err);
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
      setNotice({ text, isError: true });
      logActivity({ title, errors: [text] });
    },
    [logActivity]
  );

  useEffect(() => () => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
  }, []);

  useEffect(() => {
    if (!busy || isWeb) return;
    const timer = window.setInterval(() => {
      if (useAndroidSafMode && hasAndroidSafScanner()) {
        const p = getAndroidSafProgress();
        if (p) setProgress(p);
      } else {
        invoke<ProgressSnapshot>("get_progress")
          .then(setProgress)
          .catch(() => {});
      }
    }, 180);
    return () => window.clearInterval(timer);
  }, [busy, isWeb, useAndroidSafMode]);

  useEffect(() => {
    setPreview("");
    if (!activePhoto || !config.supportsVisualThumbnails) return;
    let alive = true;
    const loader = isWeb
      ? getWebPreview(activePhoto.id)
      : invoke<string>("get_preview", { id: activePhoto.id });
    loader
      .then((url) => {
        if (alive) setPreview(url);
      })
      .catch(() => {
        if (alive) setPreview("error");
      });
    return () => {
      alive = false;
    };
  }, [activePhoto, isWeb, config.supportsVisualThumbnails]);

  useEffect(() => {
    setAudioMeta(null);
    let createdObjectUrl: string | null = null;
    if (!activePhoto || !config.supportsAudioPreview) {
      setAudioSrc(null);
      return;
    }
    if (isWeb) {
      createdObjectUrl = getWebAudioObjectUrl(activePhoto.id);
      setAudioSrc(createdObjectUrl);
      return () => {
        if (createdObjectUrl) URL.revokeObjectURL(createdObjectUrl);
      };
    }
    const useHttpScheme = platform.os === "windows" || platform.os === "android";
    const src = useHttpScheme
      ? `http://dcmedia.localhost/track/${activePhoto.id}`
      : `dcmedia://localhost/track/${activePhoto.id}`;
    setAudioSrc(src);
    let alive = true;
    invoke<AudioMetadata>("get_audio_metadata", { id: activePhoto.id })
      .then((meta) => {
        if (alive) setAudioMeta(meta);
      })
      .catch(() => {
        if (alive) setAudioMeta(null);
      });
    return () => {
      alive = false;
    };
  }, [activePhoto, isWeb, platform.os, config.supportsAudioPreview]);

  useEffect(() => {
    if (!groups) return;
    const query = search.trim().toLowerCase();
    const visible = query
      ? groups.filter((g) => g.some((p) => formatPath(p.path).toLowerCase().includes(query)))
      : groups;
    if (!visible.some((g) => g.some((p) => p.id === activePhoto?.id))) {
      setActivePhoto(visible[0]?.[0]);
    }
  }, [groups, search, activePhoto]);

  const addRootPaths = useCallback(
    (paths: string[], protect = false, labels?: Record<string, string>) => {
      const ignoreCase = platform.os === "windows" || platform.os === "macos";
      // Web keys and Android tree URIs are not paths; their own engines check for overlaps.
      const comparable = !isWeb && !useAndroidSafMode;
      const next = [...rootsRef.current];
      let conflict: string | null = null;
      for (const path of paths) {
        if (!path || next.some((r) => r.path === path)) continue;
        const other = comparable
          ? next.find((r) => pathsOverlap(r.path, path, ignoreCase))
          : undefined;
        if (other) {
          conflict = `${formatPath(path)} overlaps ${formatPath(other.path)}, which is already added`;
          continue;
        }
        next.push({ path, protected: protect, label: labels?.[path] });
      }
      if (next.length !== rootsRef.current.length) {
        rootsRef.current = next;
        setRoots(next);
      }
      if (conflict) showNotice(conflict);
    },
    [platform.os, isWeb, useAndroidSafMode, showNotice]
  );

  async function pickFolder(
    title: string,
    onSelect: (path: string, label?: string) => void,
    options?: Omit<BrowserRequest, "title" | "onSelect">
  ): Promise<void> {
    if (isWeb) {
      try {
        const startIn =
          config.webPickerStartIn ?? (config.supportsVisualThumbnails ? "pictures" : "downloads");
        const selected = await pickWebFolder(config.supportsVisualThumbnails, startIn);
        if (selected) onSelect(selected);
      } catch (err) {
        reportError("Could not add folder", err);
      }
      return;
    }
    if (useAndroidSafMode) {
      const res = await pickAndroidSafFolder();
      if (!res.cancelled && res.uri) {
        onSelect(res.uri, res.label || res.uri);
      }
      return;
    }
    if (platform.supports_native_picker && "__TAURI_INTERNALS__" in window) {
      try {
        const selected = await openDialog({ directory: true, multiple: false, title });
        if (typeof selected === "string" && selected) {
          onSelect(selected);
        }
      } catch (err) {
        reportError("Could not open the folder picker", err);
      }
      return;
    }
    setBrowserReq({ title, onSelect, ...options });
  }

  async function pickQuarantineFolder(
    onPicked: (selection: {
      path: string | null;
      safUri: string | null;
      safLabel: string | null;
    }) => void
  ): Promise<void> {
    if (isWeb) {
      try {
        const startIn =
          config.webPickerStartIn ?? (config.supportsVisualThumbnails ? "pictures" : "downloads");
        const folder = await pickWebDestinationFolder(startIn);
        if (folder) onPicked({ path: folder, safUri: null, safLabel: null });
      } catch (err) {
        reportError("Could not choose the cleanup folder", err);
      }
      return;
    }
    if (useAndroidSafMode || (isAndroidScoped && settings.androidUseSafMove)) {
      const res = await pickAndroidSafFolder();
      if (!res.cancelled && res.uri) {
        onPicked({
          path: null,
          safUri: res.uri,
          safLabel: res.label || res.uri,
        });
      }
      return;
    }
    if (isAndroidScoped) {
      const mediaPresets = platform.suggested_folders.filter((p) => {
        const lower = p.replace(/\\/g, "/").toLowerCase();
        return isAudioMediaMode
          ? lower.endsWith("/music") ||
              lower.endsWith("/podcasts") ||
              lower.endsWith("/audiobooks") ||
              lower.endsWith("/recordings")
          : lower.endsWith("/pictures") || lower.endsWith("/dcim");
      });
      const fallbackPresets = isAudioMediaMode
        ? ["/storage/emulated/0/Music", "/storage/emulated/0/Podcasts"]
        : ["/storage/emulated/0/Pictures", "/storage/emulated/0/DCIM"];
      const suggested = mediaPresets.length > 0 ? mediaPresets : fallbackPresets;
      const initialPath =
        settings.defaultDestination && isValidMediaStorePath(settings.defaultDestination)
          ? settings.defaultDestination
          : suggested[0];
      await pickFolder(
        "Choose quarantine folder",
        (folder) => onPicked({ path: folder, safUri: null, safLabel: null }),
        {
          suggestedFolders: suggested,
          initialPath,
          allowNewPath: true,
          helperNote: isAudioMediaMode
            ? "Choose or type a folder inside Music/, Podcasts/, Audiobooks/, or Recordings/. New subfolders are created automatically."
            : "Choose or type a folder inside Pictures/ or DCIM/. New subfolders are created automatically.",
          validatePath: (p) => (isValidMediaStorePath(p) ? null : mediaRootError),
        }
      );
      return;
    }
    await pickFolder("Choose quarantine folder", (folder) =>
      onPicked({ path: folder, safUri: null, safLabel: null })
    );
  }

  function addViaPicker(protect: boolean) {
    const title = protect ? "Add protected library" : compare ? "Add target folder" : "Add folder";
    void pickFolder(title, (path, label) =>
      addRootPaths([path], protect, label ? { [path]: label } : undefined)
    );
  }

  function reorderRoot(from: number, to: number) {
    setRoots((prev) => {
      if (from === to || from < 0 || to < 0 || from >= prev.length || to >= prev.length) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }

  function toggleRootProtected(path: string) {
    setRoots((prev) =>
      prev.map((r) => (r.path === path ? { ...r, protected: !r.protected } : r))
    );
  }

  function updateSelection(nextIds: Set<number>, nextRule: KeepRuleConfig = rule) {
    setHistory((prev) => [...prev.slice(-11), { ids: checked, rule }]);
    setChecked(nextIds);
    setRule(nextRule);
  }

  function undoSelection() {
    const previous = history.at(-1);
    if (!previous) return;
    setChecked(previous.ids);
    setRule(previous.rule);
    setHistory((prev) => prev.slice(0, -1));
  }

  async function handleScan() {
    if (!isWeb && platform.is_mobile && !isSafOnlyApp && !storageGranted) {
      showNotice(config.androidPermissionBannerMessage);
      requestStorageAccess();
      return;
    }
    setBusy(true);
    webCancelledRef.current = false;
    setProgress({ phase: config.findingPhaseLabel, done: 0, total: 0 });
    try {
      const filters = resolveExtensionFilters(config, settings.enabledFormats);
      const options = {
        include_subfolders: settings.includeSubfolders,
        extensions: filters.extensions,
        excluded_extensions: filters.excluded_extensions,
        mode: config.scanModes === "exact_file_only" ? ("standard" as const) : settings.scanMode,
        include_hidden: settings.includeHidden,
        min_size: config.supportsMinSizeFilter ? settings.minFileSize : 0,
        compare: availableMatchOptions(config, settings, isWeb)
          .map((option) => option.id)
          .filter((id) => settings.compareOptions.includes(id)),
        include_hardlinks: settings.includeHardlinks,
      };
      const report = isWeb
        ? await scanWebFolders(
            roots,
            {
              ...options,
              exact_file_only: config.scanModes === "exact_file_only",
              supports_visual_thumbnails: config.supportsVisualThumbnails,
              finding_label: config.findingPhaseLabel,
              analyzing_label: config.standardAnalyzingLabel,
              standard_fingerprint: config.webStandardFingerprint,
              read_details: config.webDetails,
            },
            setWebProgress,
            () => webCancelledRef.current
          )
        : useAndroidSafMode && hasAndroidSafScanner()
          ? await startAndroidSafScan(roots, {
              include_subfolders: options.include_subfolders,
              extensions: options.extensions,
              excluded_extensions: options.excluded_extensions,
              include_hidden: options.include_hidden,
              min_size: options.min_size,
              mode: options.mode,
              compare: options.compare,
            })
          : await invoke<ScanReport>("start_scan", { roots, options });
      const sorted = report.groups.map((g) => [...g].sort(byName));
      const initialRule: KeepRuleConfig = compare
        ? { manual: false, criteria: ["name_asc"] }
        : settings.defaultKeepRule;
      setSearch("");
      setHistory([]);
      setGroups(sorted);
      setRule(initialRule);
      setChecked(pick(sorted, initialRule));
      setActivePhoto(sorted[0]?.[0]);
      setNav("results");
      const summary = `${report.count} scanned · ${sorted.length} ${
        sorted.length === 1 ? "group" : "groups"
      }${report.errors.length ? ` · ${report.errors.length} skipped` : ""}`;
      showNotice(summary);
      logActivity({ title: `Scan: ${summary}`, errors: report.errors });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (/cancelled/i.test(text)) showNotice(text);
      else reportError("Scan failed", err);
    } finally {
      setBusy(false);
    }
  }

  /**
   * Show the outcome and keep whatever is still duplicated on screen. `removed` is null when the
   * platform cannot tell which files are gone, in which case the results are no longer reliable.
   */
  function finishCleanup(
    verb: string,
    destination: string | null,
    count: number,
    removed: number[] | null,
    skipped: string[]
  ) {
    const gone = new Set(removed ?? []);
    const targets = selectedList.filter((item) => !removed || gone.has(item.id));
    const remaining = removed && groups ? dropRemoved(groups, gone) : [];
    if (remaining.length > 0) {
      const alive = new Set(remaining.flatMap((g) => g.map((p) => p.id)));
      setGroups(remaining);
      setChecked(new Set([...checked].filter((id) => alive.has(id))));
      setActivePhoto((prev) => (prev && alive.has(prev.id) ? prev : remaining[0][0]));
    } else {
      setGroups(null);
      setActivePhoto(undefined);
      setChecked(new Set());
      setNav("scan");
    }
    setHistory([]);

    const what = `${count} ${count === 1 ? config.itemNounSingular : config.itemNounPlural}`;
    const tail = skipped.length ? ` · ${skipped.length} skipped` : "";
    showNotice(`${verb} ${what}${tail}`);
    logActivity({
      title: `${verb} ${what}${destination ? ` to ${destination}` : ""}${tail}`,
      items: count > 0 ? targets.map((item) => formatPath(item.path)) : [],
      errors: skipped,
    });
  }

  async function handleCleanup() {
    if (!confirmState) return;
    const selectedMode = confirmState.mode;
    const useSafDestination =
      useAndroidSafMode || (isAndroidScoped && settings.androidUseSafMove);

    if (selectedMode === "folder") {
      if (useSafDestination && !confirmState.safUri) return;
      if (!useSafDestination && !confirmState.folder) return;
      if (isAndroidScoped && !isSafOnlyApp && !useSafDestination && confirmState.folder) {
        if (!isValidMediaStorePath(confirmState.folder)) {
          showNotice(mediaRootError);
          return;
        }
        const targetNorm = normalizeFolderKey(confirmState.folder);
        const hitsProtected = roots.some((r) => {
          if (!r.protected) return false;
          const rootNorm = normalizeFolderKey(r.path);
          return targetNorm === rootNorm || targetNorm.startsWith(`${rootNorm}/`);
        });
        if (hitsProtected) {
          showNotice("Destination folder cannot be inside a protected library");
          return;
        }
        const hitsExactRoot = roots.some((r) => normalizeFolderKey(r.path) === targetNorm);
        if (hitsExactRoot) {
          showNotice(
            isAudioMediaMode
              ? "Choose a separate subfolder inside Music/, Podcasts/, Audiobooks/, or Recordings/"
              : "Choose a separate subfolder inside Pictures/ or DCIM/"
          );
          return;
        }
      }
    }

    const chosenFolder = confirmState.folder;
    const chosenSafUri = confirmState.safUri;
    const chosenPaths = selectedList.map((item) => item.path);
    const destinationLabel =
      selectedMode !== "folder"
        ? null
        : useSafDestination
          ? confirmState.safLabel || confirmState.safUri
          : chosenFolder && formatPath(chosenFolder);
    const doneVerb =
      selectedMode === "folder" ? "Moved" : selectedMode === "permanent" ? "Deleted" : "Trashed";
    setConfirmState(null);
    setBusy(true);

    if (isWeb) {
      webCancelledRef.current = false;
      setProgress({ phase: "Removing duplicates", done: 0, total: checked.size });
      try {
        const action =
          selectedMode === "folder" && chosenFolder
            ? { kind: "folder" as const, path: chosenFolder }
            : { kind: "permanent" as const };
        const report = await runWebCleanup(
          [...checked],
          action,
          pruneEmpty,
          setWebProgress,
          () => webCancelledRef.current
        );
        finishCleanup(
          selectedMode === "folder" ? "Moved" : "Deleted",
          destinationLabel,
          report.count,
          report.removed ?? null,
          report.errors
        );
      } catch (err) {
        reportError("Cleanup failed", err);
      } finally {
        setBusy(false);
      }
      return;
    }

    // Android SAF-only app (Duplicate File Cleaner): pure Storage Access Framework cleanup.
    if (useAndroidSafMode && hasAndroidSafScanner()) {
      setProgress({ phase: "Removing duplicates", done: 0, total: checked.size });
      try {
        const actionKind = selectedMode === "folder" ? "folder" : "permanent";
        const report = await runAndroidSafCleanup(
          [...checked],
          actionKind,
          chosenSafUri || "",
          pruneEmpty
        );
        finishCleanup(
          selectedMode === "folder" ? "Moved" : "Deleted",
          destinationLabel,
          report.count,
          report.removed ?? null,
          report.errors
        );
      } catch (err) {
        reportError("Cleanup failed", err);
      } finally {
        setBusy(false);
      }
      return;
    }

    // Android 11+ MediaImages mode (Duplicate Image Cleaner): MediaStore + optional SAF move.
    if (!isSafOnlyApp && isAndroidScoped && hasAndroidMediaCleanup()) {
      setProgress({ phase: "Verifying matches", done: 0, total: checked.size });
      try {
        const verified = await invoke<{ ids: number[]; paths: string[]; errors: string[] }>(
          "prepare_mobile_cleanup",
          { ids: [...checked] }
        );
        if (verified.paths.length === 0) {
          const summary = verified.errors.length
            ? `Skipped ${verified.errors.length} changed ${verified.errors.length === 1 ? "file" : "files"}`
            : "No files ready to remove";
          showNotice(summary);
          logActivity({ title: summary, errors: verified.errors });
          return;
        }

        let res;
        if (selectedMode === "folder") {
          setProgress({
            phase: "Moving to folder",
            done: 0,
            total: verified.paths.length,
          });
          res = useSafDestination && chosenSafUri
            ? await runAndroidSafMove(verified.paths, chosenSafUri)
            : await runAndroidMediaMove(verified.paths, chosenFolder!);
        } else {
          const mode = selectedMode === "permanent" ? "permanent" : "trash";
          setProgress({
            phase: mode === "trash" ? "Moving to Trash" : `Deleting ${config.itemNounPlural}`,
            done: 0,
            total: verified.paths.length,
          });
          res = await runAndroidMediaCleanup(verified.paths, mode);
        }

        if (res.cancelled) {
          if (verified.errors.length) {
            logActivity({ title: "Cleanup cancelled", errors: verified.errors });
          }
          showNotice(res.error || "Cancelled");
          return;
        }
        if (!res.ok) {
          reportError("Cleanup failed", res.error || "Cleanup failed");
          return;
        }

        const errs = [...verified.errors];
        if (res.skipped > 0) {
          errs.push(`${res.skipped} file(s) could not be processed`);
        }
        // The media store only reports how many files it skipped, not which ones.
        const removed = res.skipped > 0 ? null : verified.ids;
        await (removed
          ? invoke("forget_files", { ids: removed })
          : invoke("clear_scan_session")
        ).catch(() => {});
        finishCleanup(doneVerb, destinationLabel, res.count, removed, errs);
      } catch (err) {
        reportError("Cleanup failed", err);
      } finally {
        setBusy(false);
      }
      return;
    }

    // Desktop & Android 10 and below: native Rust cleanup.
    const action =
      selectedMode === "permanent"
        ? { kind: "permanent" }
        : selectedMode === "folder" && chosenFolder
          ? { kind: "folder", path: chosenFolder }
          : { kind: "trash" };

    setProgress({ phase: "Removing duplicates", done: 0, total: checked.size });
    try {
      const report = await invoke<ScanReport>("run_cleanup", {
        ids: [...checked],
        action,
        pruneEmpty,
      });
      if (platform.is_mobile && !isSafOnlyApp) {
        const scanTargets = chosenFolder ? [...chosenPaths, chosenFolder] : chosenPaths;
        notifyAndroidMediaScan(scanTargets);
      }
      finishCleanup(
        doneVerb,
        destinationLabel,
        report.count,
        report.removed ?? null,
        report.errors
      );
    } catch (err) {
      reportError("Cleanup failed", err);
    } finally {
      setBusy(false);
    }
  }

  async function copyTextToClipboard(text: string): Promise<boolean> {
    if (platform.is_mobile && copyAndroidText(text)) {
      return true;
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to legacy DOM copy fallback.
    }
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }

  async function handleOpenUrl(url: string) {
    if (platform.is_mobile) {
      if (!openAndroidUrl(url)) {
        showNotice("Could not open browser");
      }
      return;
    }
    if ("__TAURI_INTERNALS__" in window) {
      try {
        await invoke("open_external_url", { url });
      } catch (err) {
        reportError("Could not open the link", err);
      }
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  async function handleOpenFolder(path: string) {
    if (platform.is_mobile) {
      if (!openAndroidFolder(path)) {
        showNotice("Could not open file manager");
      }
      return;
    }
    try {
      await invoke("open_containing_folder", { path });
    } catch (err) {
      reportError("Could not open the folder", err);
    }
  }

  const selectedList = useMemo(
    () => (groups ? groups.flat().filter((p) => checked.has(p.id)) : []),
    [groups, checked]
  );
  const selectedBytes = useMemo(
    () => selectedList.reduce((sum, p) => sum + p.size, 0),
    [selectedList]
  );

  const progressText = progress.total
    ? `${progress.phase} · ${progress.done} / ${progress.total}`
    : `${progress.phase} · ${progress.done}`;

  const isAndroidScoped = platform.is_mobile && isAndroidScopedStorage();
  const effectiveSupportsTrash =
    !useAndroidSafMode &&
    platform.supports_trash &&
    (!platform.is_mobile || androidSupportsTrash());
  const effectiveSupportsFolderMove = platform.supports_folder_move;
  const effectiveSupportsPruneEmpty =
    useAndroidSafMode || (platform.supports_prune_empty && !isAndroidScoped);

  const resolveInitialCleanupMode = (): CleanupMode => {
    const mode = settings.defaultCleanupMode;
    if (mode === "trash" && effectiveSupportsTrash) return "trash";
    if (mode === "folder" && effectiveSupportsFolderMove) return "folder";
    if (mode === "permanent") return "permanent";
    if (effectiveSupportsTrash) return "trash";
    if (effectiveSupportsFolderMove) return "folder";
    return "permanent";
  };

  const webBanner =
    isWeb && webReadOnly
      ? {
          message: webCaps?.isMobileBrowser
            ? config.webMobileBannerMessage
            : config.webReadOnlyBannerMessage,
          actionLabel: "Get the app",
          onAction: () => void handleOpenUrl(releasesUrl),
        }
      : null;

  return (
    <div className="app-frame">
      <NavRail
        active={nav}
        groupCount={groups ? groups.length : null}
        errorCount={unseenErrors}
        disabled={busy}
        onSelect={(next) => {
          if (next === "activity") setUnseenErrors(0);
          setNav(next);
        }}
      />

      <main className="main-canvas">
        <div className="view-host" key={nav}>
          {nav === "scan" && (
            <ScanView
              HeroArt={config.HeroArt}
              roots={roots}
              compare={compare}
              isMobile={platform.is_mobile}
              isWeb={isWeb}
              supportsWebDrop={Boolean(webCaps?.supportsFileSystemAccess)}
              showPermissionBanner={!isWeb && platform.is_mobile && !isSafOnlyApp && !storageGranted}
              permissionMessage={config.androidPermissionBannerMessage}
              compareLibraryDescription={config.compareLibraryDescription}
              compareTargetDescription={config.compareTargetDescription}
              webBanner={webBanner}
              busy={busy}
              onModeChange={setCompare}
              onAddPicker={addViaPicker}
              onAddPaths={(paths) => {
                void invoke<string[]>("filter_directories", { paths })
                  .catch(() => paths)
                  .then((folders) => {
                    if (folders.length > 0) addRootPaths(folders, false);
                    else showNotice("Drop folders, not single files");
                  });
              }}
              onAddDroppedItems={(items, protect) => {
                void addDroppedWebHandles(items).then(({ added, rejected }) => {
                  if (added.length > 0) addRootPaths(added, protect);
                  if (rejected.length > 0) showNotice(rejected.join(" · "));
                });
              }}
              onReorder={reorderRoot}
              onToggleProtected={toggleRootProtected}
              onRemove={(path) => {
                if (isWeb) removeWebRoot(path);
                setRoots((prev) => prev.filter((r) => r.path !== path));
              }}
              onRequestStorageAccess={requestStorageAccess}
              onStartScan={handleScan}
            />
          )}

          {nav === "results" && groups && (
            <ResultsView
              groups={groups}
              compare={compare}
              isWeb={isWeb}
              readOnly={webReadOnly}
              supportsVisualThumbnails={config.supportsVisualThumbnails}
              supportsAudioPreview={Boolean(config.supportsAudioPreview)}
              detailsLabel={config.detailsLabel}
              audioMeta={audioMeta}
              audioSrc={audioSrc}
              formatGroups={config.formatGroups}
              supportsOpenFolder={platform.supports_open_folder}
              search={search}
              sort={sort}
              rule={rule}
              checked={checked}
              historyLength={history.length}
              activePhoto={activePhoto}
              preview={preview}
              onSearchChange={setSearch}
              onSortChange={setSort}
              onRuleChange={(nextRule) => updateSelection(pick(groups, nextRule), nextRule)}
              onUndo={undoSelection}
              onSelectionChange={updateSelection}
              onSelectPhoto={setActivePhoto}
              onOpenFolder={handleOpenFolder}
              onGetApp={() => void handleOpenUrl(releasesUrl)}
              onReviewChanges={() => {
                setPruneEmpty(settings.defaultPruneEmpty);
                setConfirmState({
                  mode: resolveInitialCleanupMode(),
                  folder: settings.defaultDestination,
                  safUri: settings.androidSafTreeUri,
                  safLabel: settings.androidSafTreeLabel,
                });
              }}
            />
          )}

          {nav === "activity" && (
            <ActivityView
              entries={activity}
              onClear={() => setActivity([])}
              onCopy={() => {
                void copyTextToClipboard(activityToText(activity)).then((ok) =>
                  showNotice(ok ? "Copied log" : "Copy failed")
                );
              }}
            />
          )}

          {nav === "settings" && (
            <SettingsView
              config={config}
              appVersion={platform.version}
              os={platform.os}
              arch={platform.arch}
              isWeb={isWeb}
              canSelfInstall={platform.can_self_install}
              canInstallPwa={Boolean(isWeb && deferredInstallPrompt)}
              settings={settings}
              isDark={isDark}
              isAndroidScoped={isAndroidScoped}
              supportsTrash={effectiveSupportsTrash}
              supportsFolderMove={effectiveSupportsFolderMove}
              supportsPruneEmpty={effectiveSupportsPruneEmpty}
              onChange={(next) => {
                if (isWeb && settings.defaultDestination !== null && next.defaultDestination === null) {
                  void clearSavedWebDestination();
                }
                setSettings(next);
              }}
              onOpenUrl={handleOpenUrl}
              onCopyText={copyTextToClipboard}
              onInstallPwa={async () => {
                if (!deferredInstallPrompt) return;
                await deferredInstallPrompt.prompt();
                const choice = await deferredInstallPrompt.userChoice;
                if (choice.outcome === "accepted") {
                  setDeferredInstallPrompt(null);
                  showNotice("Web app installed");
                }
              }}
              onInstallSelf={async () => {
                const location = await invoke<string>("install_self");
                setPlatform((prev) => ({ ...prev, can_self_install: false }));
                showNotice("Installed successfully");
                return location;
              }}
              onPickDestination={() => {
                void pickQuarantineFolder((picked) =>
                  setSettings((prev) => ({
                    ...prev,
                    defaultDestination:
                      picked.path !== null ? picked.path : prev.defaultDestination,
                    androidSafTreeUri:
                      picked.safUri !== null ? picked.safUri : prev.androidSafTreeUri,
                    androidSafTreeLabel:
                      picked.safLabel !== null ? picked.safLabel : prev.androidSafTreeLabel,
                  }))
                );
              }}
            />
          )}
        </div>

        {busy && (
          <div className="floating-progress" role="status">
            <div className="progress-info">
              <span className="tabular">{progressText}</span>
              <div className="m3-linear-track">
                <div
                  className={`m3-linear-bar ${progress.total > 0 ? "" : "is-indeterminate"}`}
                  style={
                    progress.total > 0
                      ? { width: `${Math.min(100, (progress.done / progress.total) * 100)}%` }
                      : undefined
                  }
                />
              </div>
            </div>
            <button
              type="button"
              className="m3-btn m3-btn-tonal"
              onClick={() => {
                if (isWeb) {
                  webCancelledRef.current = true;
                } else if (useAndroidSafMode && hasAndroidSafScanner()) {
                  cancelAndroidSafOperation();
                } else {
                  invoke("cancel_operation").catch(() => {});
                }
              }}
            >
              Cancel
            </button>
          </div>
        )}

        {!busy && notice && (
          <div
            className={`m3-snackbar ${notice.isError ? "is-error" : ""}`}
            role={notice.isError ? "alert" : "status"}
          >
            <span>{notice.text}</span>
            <button type="button" className="snackbar-dismiss" onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        )}
      </main>

      {confirmState !== null && (
        <Modal ariaLabel="Confirm removal" onClose={() => setConfirmState(null)}>
          <h2 className="dialog-title">
            Remove {selectedList.length} {selectedList.length === 1 ? "duplicate" : "duplicates"}
          </h2>
          <p className="dialog-sub tabular">{formatBytes(selectedBytes)}</p>

          <LongList
            className="confirm-list"
            lines={selectedList.map((item) => formatPath(item.path))}
          />

          {(() => {
            const actionOptions = [
              ...(effectiveSupportsTrash ? [{ label: "Trash", value: "trash" }] : []),
              ...(effectiveSupportsFolderMove ? [{ label: "Folder", value: "folder" }] : []),
              { label: "Delete", value: "permanent" },
            ];
            return (
              <div className="dialog-option">
                <span>Action</span>
                {actionOptions.length > 1 ? (
                  <SegmentedControl
                    ariaLabel="Cleanup action"
                    value={confirmState.mode}
                    onChange={(mode) =>
                      setConfirmState((prev) =>
                        prev ? { ...prev, mode: mode as CleanupMode } : prev
                      )
                    }
                    options={actionOptions}
                  />
                ) : (
                  <span className="muted-sm">Delete permanently</span>
                )}
              </div>
            );
          })()}

          {effectiveSupportsFolderMove && confirmState.mode === "folder" && (() => {
            const usingSaf =
              useAndroidSafMode || (isAndroidScoped && settings.androidUseSafMove);
            const currentLabel = usingSaf
              ? confirmState.safLabel || "No folder selected"
              : confirmState.folder
                ? formatPath(confirmState.folder)
                : "No folder selected";
            const invalidMediaStorePath =
              !isSafOnlyApp &&
              isAndroidScoped &&
              !usingSaf &&
              Boolean(confirmState.folder) &&
              !isValidMediaStorePath(confirmState.folder!);
            return (
              <>
                <div className="dest-bar">
                  <span
                    className="dest-value"
                    title={currentLabel !== "No folder selected" ? currentLabel : undefined}
                  >
                    {currentLabel}
                  </span>
                  <button
                    type="button"
                    className="m3-btn m3-btn-outlined"
                    onClick={() => {
                      void pickQuarantineFolder((picked) =>
                        setConfirmState((prev) =>
                          prev
                            ? {
                                ...prev,
                                folder: picked.path !== null ? picked.path : prev.folder,
                                safUri: picked.safUri !== null ? picked.safUri : prev.safUri,
                                safLabel:
                                  picked.safLabel !== null ? picked.safLabel : prev.safLabel,
                              }
                            : prev
                        )
                      );
                    }}
                  >
                    <FolderOpenIcon className="btn-glyph" />
                    Choose folder…
                  </button>
                </div>
                {isWeb && !confirmState.folder && (
                  <p className="muted-sm">
                    Choose a separate folder (for example, Duplicates) — your choice will be remembered.
                  </p>
                )}
                {invalidMediaStorePath && (
                  <p className="danger-note">
                    {mediaRootError}
                  </p>
                )}
              </>
            );
          })()}

          {confirmState.mode === "permanent" && (
            <p className="danger-note">Permanent — files cannot be recovered from Trash.</p>
          )}

          {effectiveSupportsPruneEmpty && (
            <div className="dialog-option">
              <span>Remove empty subfolders</span>
              <Switch
                checked={pruneEmpty}
                ariaLabel="Remove empty subfolders"
                onChange={setPruneEmpty}
              />
            </div>
          )}

          <div className="dialog-actions">
            <button
              type="button"
              className="m3-btn m3-btn-text"
              onClick={() => setConfirmState(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className={`m3-btn ${
                confirmState.mode === "permanent" ? "m3-btn-danger" : "m3-btn-filled"
              }`}
              disabled={
                confirmState.mode === "folder" &&
                (useAndroidSafMode || (isAndroidScoped && settings.androidUseSafMove)
                  ? !confirmState.safUri
                  : !confirmState.folder ||
                    (!isSafOnlyApp &&
                      isAndroidScoped &&
                      !isValidMediaStorePath(confirmState.folder)))
              }
              onClick={handleCleanup}
            >
              {confirmState.mode === "permanent"
                ? "Delete permanently"
                : confirmState.mode === "folder"
                  ? "Move to folder"
                  : "Send to Trash"}
            </button>
          </div>
        </Modal>
      )}

      {browserReq && (
        <FolderBrowserModal
          title={browserReq.title}
          suggestedFolders={browserReq.suggestedFolders ?? platform.suggested_folders}
          initialPath={browserReq.initialPath}
          allowNewPath={browserReq.allowNewPath}
          helperNote={browserReq.helperNote}
          validatePath={browserReq.validatePath}
          permissionMessage={config.androidPermissionBannerMessage}
          itemNounSingular={config.itemNounSingular}
          itemNounPlural={config.itemNounPlural}
          storageGranted={storageGranted}
          onRequestStorageAccess={requestStorageAccess}
          onClose={() => setBrowserReq(null)}
          onSelect={(selected) => {
            const cb = browserReq.onSelect;
            setBrowserReq(null);
            cb(selected);
          }}
        />
      )}
    </div>
  );
}
