import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  canAndroidInstallUpdates,
  deleteAndroidUpdateFile,
  downloadAndroidReleaseApk,
  getPendingAndroidApks,
  installAndroidApk,
  isAndroidAppInstalled,
  launchAndroidApp,
  openAndroidInstallSettings,
  type AndroidUpdateProgress,
  type PendingAndroidApk,
} from "../androidBridge.ts";
import { DEFAULT_MIN_SIZE_OPTIONS, type CleanerAppConfig } from "../appConfig.ts";
import {
  isPendingApkNewer,
  sisterAppsFor,
  type FamilyAppEntry,
} from "../familyCatalog.ts";
import { FamilyAppMark } from "./FamilyAppMark.tsx";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  HelpIcon,
  TuneIcon,
} from "./Icons.tsx";
import { KeepRuleModal } from "./KeepRuleModal.tsx";
import { M3Select } from "./M3Select.tsx";
import { Modal } from "./Modal.tsx";
import { SegmentedControl } from "./SegmentedControl.tsx";
import { Switch } from "./Switch.tsx";
import { formatKeepRuleSummary } from "../rules.ts";
import {
  availableMatchOptions,
  createDefaultSettings,
  type AppSettings,
  type CleanupMode,
  type ScanMode,
} from "../settings.ts";
import { getSwatchDisplayColor, SEED_PRESETS, type ThemeMode } from "../theme.ts";
import { formatBytes, formatPath } from "../types.ts";
import {
  checkForUpdates,
  expectedAndroidAssetName,
  fetchLatestRelease,
  releasesUrlFor,
  repoUrlFor,
  type LatestReleaseResult,
  type UpdateCheckResult,
} from "../updates.ts";

type UpdateInstallResult = {
  status: string;
  message: string;
  file_path: string | null;
  command: string | null;
};

type SettingsViewProps = {
  config: CleanerAppConfig;
  appVersion: string;
  os: string;
  arch?: string;
  isWeb?: boolean;
  canSelfInstall: boolean;
  canInstallPwa?: boolean;
  settings: AppSettings;
  isDark: boolean;
  isAndroidScoped: boolean;
  supportsTrash: boolean;
  supportsFolderMove: boolean;
  supportsPruneEmpty: boolean;
  onChange: (next: AppSettings) => void;
  onPickDestination: () => void;
  onOpenUrl: (url: string) => void;
  onCopyText?: (text: string) => Promise<boolean>;
  onInstallSelf: () => Promise<string>;
  onInstallPwa?: () => Promise<void>;
};

export function SettingsView({
  config,
  appVersion,
  os,
  arch,
  isWeb = false,
  canSelfInstall,
  canInstallPwa = false,
  settings,
  isDark,
  isAndroidScoped,
  supportsTrash,
  supportsFolderMove,
  supportsPruneEmpty,
  onChange,
  onPickDestination,
  onOpenUrl,
  onCopyText,
  onInstallSelf,
  onInstallPwa,
}: SettingsViewProps) {
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [formatsHelpOpen, setFormatsHelpOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updatingApp, setUpdatingApp] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<AndroidUpdateProgress>({
    phase: "",
    done: 0,
    total: 0,
  });
  const [updateInstallError, setUpdateInstallError] = useState<string | null>(null);
  const [updateInstallResult, setUpdateInstallResult] = useState<UpdateInstallResult | null>(null);
  const [verifiedApkPath, setVerifiedApkPath] = useState<string | null>(null);
  const [needsInstallPerm, setNeedsInstallPerm] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [installingSelf, setInstallingSelf] = useState(false);
  const [installedPath, setInstalledPath] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [installPermAllowed, setInstallPermAllowed] = useState(
    () => os !== "android" || canAndroidInstallUpdates()
  );
  const [pendingApks, setPendingApks] = useState<Record<string, PendingAndroidApk>>({});
  const [installedSisters, setInstalledSisters] = useState<string[]>([]);
  const [sisterLaunchError, setSisterLaunchError] = useState<Record<string, string>>({});
  const [sisterModalApp, setSisterModalApp] = useState<FamilyAppEntry | null>(null);
  const [sisterLoadingRelease, setSisterLoadingRelease] = useState(false);
  const [sisterRelease, setSisterRelease] = useState<LatestReleaseResult | null>(null);
  const [sisterInstalling, setSisterInstalling] = useState(false);
  const [sisterProgress, setSisterProgress] = useState<AndroidUpdateProgress>({
    phase: "",
    done: 0,
    total: 0,
  });
  const [sisterError, setSisterError] = useState<string | null>(null);
  const [sisterInstallResult, setSisterInstallResult] = useState<UpdateInstallResult | null>(null);
  const [sisterVerifiedApkPath, setSisterVerifiedApkPath] = useState<string | null>(null);
  const [sisterNeedsInstallPerm, setSisterNeedsInstallPerm] = useState(false);
  const [sisterCopiedCommand, setSisterCopiedCommand] = useState(false);
  const awaitingPermForRef = useRef<string | null>(null);
  const verifiedApkPathRef = useRef<string | null>(null);
  const sisterVerifiedApkPathRef = useRef<string | null>(null);
  const verifiedPathsSetRef = useRef<Set<string>>(new Set());
  const pendingApksRef = useRef<Record<string, PendingAndroidApk>>({});

  verifiedApkPathRef.current = verifiedApkPath;
  sisterVerifiedApkPathRef.current = sisterVerifiedApkPath;
  pendingApksRef.current = pendingApks;

  const sisters = useMemo(() => sisterAppsFor(config.slug), [config.slug]);
  const pendingSelfApk = os === "android" ? pendingApks[config.slug] ?? null : null;
  const sisterPendingApk =
    os === "android" && sisterModalApp ? pendingApks[sisterModalApp.slug] ?? null : null;

  function refreshPendingAndInstalled() {
    if (isWeb) return { allowed: true };
    if (os === "android") {
      const installed = sisters
        .filter((app) => isAndroidAppInstalled(app.androidPackage))
        .map((app) => app.slug);
      setInstalledSisters(installed);
      const allowed = canAndroidInstallUpdates();
      setInstallPermAllowed(allowed);
      const nextPending: Record<string, PendingAndroidApk> = {};
      for (const apk of getPendingAndroidApks()) {
        if (apk.slug === config.slug && !isPendingApkNewer(apk.tag, appVersion)) {
          deleteAndroidUpdateFile(apk.filePath);
          continue;
        }
        if (installed.includes(apk.slug)) {
          deleteAndroidUpdateFile(apk.filePath);
          continue;
        }
        nextPending[apk.slug] = apk;
      }
      setPendingApks(nextPending);
      return { allowed };
    }
    invoke<string[]>("get_installed_sister_apps")
      .then((slugs) => setInstalledSisters(Array.isArray(slugs) ? slugs : []))
      .catch(() => {});
    return { allowed: true };
  }

  useEffect(() => {
    refreshPendingAndInstalled();
    if (isWeb) return;

    const handlePermReturn = (allowedOverride?: boolean) => {
      const state = refreshPendingAndInstalled();
      const allowed = typeof allowedOverride === "boolean" ? allowedOverride : state.allowed;
      if (os !== "android" || !allowed || !awaitingPermForRef.current) return;
      const target = awaitingPermForRef.current;
      awaitingPermForRef.current = null;
      if (target === "self") {
        const vPath = verifiedApkPathRef.current;
        if (vPath && verifiedPathsSetRef.current.has(vPath)) {
          launchVerifiedApk(vPath);
        } else if (pendingApksRef.current[config.slug]) {
          void verifyAndLaunchPendingSelf(pendingApksRef.current[config.slug]);
        }
      } else {
        const vPath = sisterVerifiedApkPathRef.current;
        const app = sisters.find((s) => s.slug === target);
        if (vPath && verifiedPathsSetRef.current.has(vPath)) {
          launchSisterApk(vPath);
        } else if (app && pendingApksRef.current[target]) {
          void verifyAndLaunchPendingSister(app, pendingApksRef.current[target]);
        }
      }
    };

    const onPermChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ allowed?: boolean }>).detail;
      handlePermReturn(typeof detail?.allowed === "boolean" ? detail.allowed : undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") handlePermReturn();
    };
    const onFocus = () => handlePermReturn();

    window.addEventListener("android-install-permission-changed", onPermChanged);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("android-install-permission-changed", onPermChanged);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWeb, os, appVersion, config.slug]);

  const AppMark = config.AppMark;
  const repoUrl = repoUrlFor(config.repoSlug);
  const releasesUrl = releasesUrlFor(config.repoSlug);
  const showAndroidSafToggle =
    isAndroidScoped &&
    (config.androidStorageMode === "media_images" ||
      config.androidStorageMode === "media_audio");
  const mediaMoveHint =
    config.androidMediaMoveHint ??
    (config.androidStorageMode === "media_audio"
      ? "Allow moving outside Music/ and Recordings/ via Android folder picker"
      : "Allow moving outside Pictures/ and DCIM/ via Android folder picker");
  const mediaMoveShortHint =
    config.androidStorageMode === "media_audio"
      ? "Must be under Music/, Podcasts/, Audiobooks/, or Recordings/"
      : "Must be under Pictures/ or DCIM/";
  const minSizeOptions = config.minSizeOptions ?? DEFAULT_MIN_SIZE_OPTIONS;

  async function handleInstallClick() {
    if (installingSelf) return;
    setInstallingSelf(true);
    setInstallError(null);
    try {
      const location = await onInstallSelf();
      setInstalledPath(location);
    } catch (err) {
      setInstallError(String(err));
    } finally {
      setInstallingSelf(false);
    }
  }

  async function handleCheckUpdates() {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateResult(null);
    setUpdateInstallError(null);
    setUpdateInstallResult(null);
    setVerifiedApkPath(null);
    setNeedsInstallPerm(false);
    setCopiedCommand(false);
    const result = await checkForUpdates(appVersion, config.repoSlug);
    setUpdateResult(result);
    setCheckingUpdate(false);
    if (result.status === "available") {
      setUpdateModalOpen(true);
    }
  }

  function launchVerifiedApk(apkPath: string) {
    const res = installAndroidApk(apkPath);
    if (res === "started") {
      setNeedsInstallPerm(false);
      setUpdateInstallError(null);
      setUpdateInstallResult({
        status: "launched_installer",
        message: "Verified APK opened in the Android installer.",
        file_path: apkPath,
        command: null,
      });
    } else if (res === "needs_permission") {
      setInstallPermAllowed(false);
      setNeedsInstallPerm(true);
      setUpdateInstallError(null);
    } else {
      setUpdateInstallError(res.replace(/^error:/, "") || "Could not launch APK installer.");
    }
  }

  function launchSisterApk(apkPath: string) {
    const res = installAndroidApk(apkPath);
    if (res === "started") {
      setSisterNeedsInstallPerm(false);
      setSisterError(null);
      setSisterInstallResult({
        status: "launched_installer",
        message: "Verified APK opened in the Android installer.",
        file_path: apkPath,
        command: null,
      });
    } else if (res === "needs_permission") {
      setInstallPermAllowed(false);
      setSisterNeedsInstallPerm(true);
      setSisterError(null);
    } else {
      setSisterError(res.replace(/^error:/, "") || "Could not launch APK installer.");
    }
  }

  async function verifyAndLaunchPendingSelf(pending: PendingAndroidApk) {
    if (updatingApp) return;
    setUpdatingApp(true);
    setUpdateInstallError(null);
    setUpdateInstallResult(null);
    setNeedsInstallPerm(false);
    setUpdateProgress({ phase: "Verifying signature", done: 0, total: 0 });
    try {
      await invoke("verify_downloaded_update", {
        filePath: pending.filePath,
        sumsText: pending.sumsText,
        sigB64: pending.sigB64,
        assetName: pending.assetName,
        slug: config.slug,
      });
    } catch (err) {
      deleteAndroidUpdateFile(pending.filePath);
      setVerifiedApkPath(null);
      refreshPendingAndInstalled();
      setUpdateInstallError(String(err));
      setUpdatingApp(false);
      return;
    }
    verifiedPathsSetRef.current.add(pending.filePath);
    setVerifiedApkPath(pending.filePath);
    launchVerifiedApk(pending.filePath);
    setUpdatingApp(false);
  }

  function discardPendingApk(pending: PendingAndroidApk) {
    deleteAndroidUpdateFile(pending.filePath);
    if (verifiedApkPath === pending.filePath) {
      setVerifiedApkPath(null);
      setNeedsInstallPerm(false);
      setUpdateInstallResult(null);
    }
    if (sisterVerifiedApkPath === pending.filePath) {
      setSisterVerifiedApkPath(null);
      setSisterNeedsInstallPerm(false);
      setSisterInstallResult(null);
    }
    if (awaitingPermForRef.current === (pending.slug === config.slug ? "self" : pending.slug)) {
      awaitingPermForRef.current = null;
    }
    refreshPendingAndInstalled();
  }

  async function handleDownloadAndUpdate() {
    if (updatingApp || updateResult?.status !== "available") return;
    if (os === "android" && pendingSelfApk?.tag === updateResult.tag) {
      await verifyAndLaunchPendingSelf(pendingSelfApk);
      return;
    }
    setUpdatingApp(true);
    setUpdateInstallError(null);
    setUpdateInstallResult(null);
    setNeedsInstallPerm(false);
    setCopiedCommand(false);
    setUpdateProgress({ phase: "Preparing update", done: 0, total: 0 });

    if (os === "android") {
      const assetName = expectedAndroidAssetName(updateResult.tag, arch, config.slug);
      if (!assetName) {
        setUpdatingApp(false);
        setUpdateInstallError("No compatible Android APK found for this device architecture.");
        return;
      }
      try {
        const downloaded = await downloadAndroidReleaseApk(
          config.slug,
          updateResult.tag,
          assetName,
          setUpdateProgress
        );
        if (!downloaded.ok) {
          setUpdateInstallError(downloaded.error || "Could not download update.");
          return;
        }
        setUpdateProgress({ phase: "Verifying signature", done: 0, total: 0 });
        try {
          await invoke("verify_downloaded_update", {
            filePath: downloaded.filePath,
            sumsText: downloaded.sumsText,
            sigB64: downloaded.sigB64,
            assetName,
            slug: config.slug,
          });
        } catch (err) {
          deleteAndroidUpdateFile(downloaded.filePath);
          refreshPendingAndInstalled();
          setUpdateInstallError(String(err));
          return;
        }
        verifiedPathsSetRef.current.add(downloaded.filePath);
        setVerifiedApkPath(downloaded.filePath);
        refreshPendingAndInstalled();
        launchVerifiedApk(downloaded.filePath);
      } finally {
        setUpdatingApp(false);
      }
      return;
    }

    const pollTimer = window.setInterval(() => {
      invoke<AndroidUpdateProgress>("get_update_progress")
        .then(setUpdateProgress)
        .catch(() => {});
    }, 150);

    try {
      const result = await invoke<UpdateInstallResult>("start_desktop_update", {
        tag: updateResult.tag,
      });
      setUpdateInstallResult(result);
    } catch (err) {
      setUpdateInstallError(String(err));
    } finally {
      window.clearInterval(pollTimer);
      setUpdatingApp(false);
    }
  }

  async function openSisterModal(app: FamilyAppEntry, skipFetch = false) {
    setSisterModalApp(app);
    setSisterError(null);
    setSisterInstallResult(null);
    setSisterVerifiedApkPath(null);
    setSisterNeedsInstallPerm(false);
    setSisterCopiedCommand(false);
    setSisterProgress({ phase: "", done: 0, total: 0 });
    setSisterRelease(null);
    if (skipFetch) {
      setSisterLoadingRelease(false);
      return;
    }
    setSisterLoadingRelease(true);
    const result = await fetchLatestRelease(app.repoSlug);
    setSisterRelease(result);
    setSisterLoadingRelease(false);
  }

  async function verifyAndLaunchPendingSister(app: FamilyAppEntry, pending: PendingAndroidApk) {
    if (sisterInstalling) return;
    setSisterInstalling(true);
    setSisterError(null);
    setSisterInstallResult(null);
    setSisterNeedsInstallPerm(false);
    setSisterProgress({ phase: "Verifying signature", done: 0, total: 0 });
    try {
      await invoke("verify_downloaded_update", {
        filePath: pending.filePath,
        sumsText: pending.sumsText,
        sigB64: pending.sigB64,
        assetName: pending.assetName,
        slug: app.slug,
      });
    } catch (err) {
      deleteAndroidUpdateFile(pending.filePath);
      setSisterVerifiedApkPath(null);
      refreshPendingAndInstalled();
      setSisterError(String(err));
      setSisterInstalling(false);
      return;
    }
    verifiedPathsSetRef.current.add(pending.filePath);
    setSisterVerifiedApkPath(pending.filePath);
    launchSisterApk(pending.filePath);
    setSisterInstalling(false);
  }

  async function handleInstallSisterApp() {
    if (!sisterModalApp || sisterInstalling) return;
    const app = sisterModalApp;
    if (os === "android" && pendingApks[app.slug]) {
      await verifyAndLaunchPendingSister(app, pendingApks[app.slug]);
      return;
    }
    if (sisterRelease?.status !== "ok") return;

    setSisterInstalling(true);
    setSisterError(null);
    setSisterInstallResult(null);
    setSisterNeedsInstallPerm(false);
    setSisterCopiedCommand(false);
    setSisterProgress({ phase: "Preparing download", done: 0, total: 0 });

    if (os === "android") {
      const assetName = expectedAndroidAssetName(sisterRelease.tag, arch, app.slug);
      if (!assetName) {
        setSisterInstalling(false);
        setSisterError("No compatible Android APK found for this device architecture.");
        return;
      }
      try {
        const downloaded = await downloadAndroidReleaseApk(
          app.slug,
          sisterRelease.tag,
          assetName,
          setSisterProgress
        );
        if (!downloaded.ok) {
          setSisterError(downloaded.error || "Could not download app.");
          return;
        }
        setSisterProgress({ phase: "Verifying signature", done: 0, total: 0 });
        try {
          await invoke("verify_downloaded_update", {
            filePath: downloaded.filePath,
            sumsText: downloaded.sumsText,
            sigB64: downloaded.sigB64,
            assetName,
            slug: app.slug,
          });
        } catch (err) {
          deleteAndroidUpdateFile(downloaded.filePath);
          refreshPendingAndInstalled();
          setSisterError(String(err));
          return;
        }
        verifiedPathsSetRef.current.add(downloaded.filePath);
        setSisterVerifiedApkPath(downloaded.filePath);
        refreshPendingAndInstalled();
        launchSisterApk(downloaded.filePath);
      } finally {
        setSisterInstalling(false);
      }
      return;
    }

    const pollTimer = window.setInterval(() => {
      invoke<AndroidUpdateProgress>("get_update_progress")
        .then(setSisterProgress)
        .catch(() => {});
    }, 150);

    try {
      const result = await invoke<UpdateInstallResult>("install_sister_app", {
        slug: app.slug,
        tag: sisterRelease.tag,
      });
      setSisterInstallResult(result);
      refreshPendingAndInstalled();
    } catch (err) {
      setSisterError(String(err));
    } finally {
      window.clearInterval(pollTimer);
      setSisterInstalling(false);
    }
  }

  async function handleLaunchSister(app: FamilyAppEntry) {
    setSisterLaunchError((prev) => {
      if (!prev[app.slug]) return prev;
      const next = { ...prev };
      delete next[app.slug];
      return next;
    });
    if (os === "android") {
      if (!launchAndroidApp(app.androidPackage)) {
        setSisterLaunchError((prev) => ({
          ...prev,
          [app.slug]: `Could not open ${app.name}.`,
        }));
      }
      return;
    }
    try {
      await invoke("launch_sister_app", { slug: app.slug });
    } catch (err) {
      setSisterLaunchError((prev) => ({ ...prev, [app.slug]: String(err) }));
    }
  }

  function update<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
    onChange({ ...settings, [key]: value });
  }

  function toggleFormat(id: string) {
    const exists = settings.enabledFormats.includes(id);
    if (exists && settings.enabledFormats.length === 1) return;
    const next = exists
      ? settings.enabledFormats.filter((x) => x !== id)
      : [...settings.enabledFormats, id];
    update("enabledFormats", next);
  }

  const webSkippedFormats =
    isWeb && config.scanModes === "standard_and_fast" && settings.scanMode === "standard"
      ? config.formatGroups.filter(
          (g) => g.webStandardLimited && settings.enabledFormats.includes(g.id)
        )
      : [];

  return (
    <div className="view">
      <header className="view-header">
        <h1 className="view-title">Settings</h1>
        <button
          type="button"
          className="m3-btn m3-btn-text"
          onClick={() => setResetOpen(true)}
        >
          Reset
        </button>
      </header>

      <div className="settings-scroll">
        <section className="settings-group">
          <h2 className="settings-heading">Appearance</h2>

          <div className="setting-row">
            <span className="setting-title">Theme</span>
            <SegmentedControl
              ariaLabel="Theme mode"
              value={settings.themeMode}
              onChange={(mode) => update("themeMode", mode as ThemeMode)}
              options={[
                { label: "Light", value: "light" },
                { label: "System", value: "system" },
                { label: "Dark", value: "dark" },
              ]}
            />
          </div>

          <div className="setting-row">
            <span className="setting-title">Accent</span>
            <div className="swatch-row" role="radiogroup" aria-label="Accent color">
              {SEED_PRESETS.map((preset) => {
                const selected = settings.seedColor.toLowerCase() === preset.hex.toLowerCase();
                const swatch = getSwatchDisplayColor(preset.hex, isDark);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={preset.label}
                    title={preset.label}
                    className={`swatch ${selected ? "is-selected" : ""}`}
                    style={{ background: swatch.fill }}
                    onClick={() => update("seedColor", preset.hex)}
                  >
                    {selected && (
                      <CheckIcon className="swatch-check" style={{ color: swatch.check }} />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-heading">Scanning</h2>

          {config.scanModes === "standard_and_fast" ? (
            <div className="setting-row is-wrap">
              <div className="setting-copy">
                <span className="setting-title">Scan mode</span>
                <span className="setting-sub is-wrap">
                  {settings.scanMode === "fast"
                    ? isWeb
                      ? config.exactFileDescriptionWeb
                      : config.exactFileDescriptionNative
                    : (isWeb && config.standardDescriptionWeb
                        ? config.standardDescriptionWeb
                        : config.standardDescription) ??
                      "Exact pixels · Matches identical images across formats and metadata"}
                </span>
              </div>
              <SegmentedControl
                ariaLabel="Scan mode"
                value={settings.scanMode}
                onChange={(mode) => update("scanMode", mode as ScanMode)}
                options={[
                  { label: "Standard", value: "standard" },
                  { label: "Fast", value: "fast" },
                ]}
              />
            </div>
          ) : (
            <div className="setting-row is-wrap">
              <div className="setting-copy">
                <span className="setting-title">Scan method</span>
                <span className="setting-sub is-wrap">
                  {isWeb ? config.exactFileDescriptionWeb : config.exactFileDescriptionNative}
                </span>
              </div>
            </div>
          )}

          {availableMatchOptions(config, settings, isWeb).map((option) => (
            <div className="setting-row is-toggle-row" key={option.id}>
              <div className="setting-copy">
                <span className="setting-title">{option.title}</span>
                <span className="setting-sub is-wrap">{option.description}</span>
              </div>
              <Switch
                checked={settings.compareOptions.includes(option.id)}
                ariaLabel={option.title}
                onChange={(on) =>
                  update(
                    "compareOptions",
                    on
                      ? [...settings.compareOptions, option.id]
                      : settings.compareOptions.filter((id) => id !== option.id)
                  )
                }
              />
            </div>
          ))}

          {!isWeb && os !== "android" && os !== "ios" && (
            <div className="setting-row is-toggle-row">
              <div className="setting-copy">
                <span className="setting-title">Include hard links</span>
                <span className="setting-sub is-wrap">
                  Off (default): several names of one stored file are not listed as duplicates.
                  Removing one would free no space.
                </span>
              </div>
              <Switch
                checked={settings.includeHardlinks}
                ariaLabel="Include hard links"
                onChange={(val) => update("includeHardlinks", val)}
              />
            </div>
          )}

          {config.supportsMinSizeFilter && (
            <div className="setting-row is-inline-action">
              <span className="setting-title">Minimum file size</span>
              <M3Select
                ariaLabel="Minimum file size"
                value={settings.minFileSize}
                onChange={(value) => update("minFileSize", value)}
                options={minSizeOptions.map((opt) => ({ label: opt.label, value: opt.value }))}
              />
            </div>
          )}

          <div className="setting-row">
            <span className="setting-title">Include subfolders</span>
            <Switch
              checked={settings.includeSubfolders}
              ariaLabel="Include subfolders"
              onChange={(val) => update("includeSubfolders", val)}
            />
          </div>

          <div className="setting-row">
            <span className="setting-title">Include hidden files</span>
            <Switch
              checked={settings.includeHidden}
              ariaLabel="Include hidden files"
              onChange={(val) => update("includeHidden", val)}
            />
          </div>

          <div className="setting-row is-wrap">
            <div className="setting-label-cluster">
              <span className="setting-title">{config.formatFilterTitle}</span>
              <button
                type="button"
                className="m3-icon-btn setting-help-btn"
                aria-label={`About ${config.formatHelpTitle.toLowerCase()}`}
                title={config.formatHelpTitle}
                onClick={() => setFormatsHelpOpen(true)}
              >
                <HelpIcon className="btn-glyph" />
              </button>
            </div>
            <div className="filter-chips" role="group" aria-label={`Enabled ${config.formatFilterTitle.toLowerCase()}`}>
              {config.formatGroups.map((group) => {
                const active = settings.enabledFormats.includes(group.id);
                return (
                  <button
                    key={group.id}
                    type="button"
                    className={`m3-filter-chip ${active ? "is-selected" : ""}`}
                    aria-pressed={active}
                    onClick={() => toggleFormat(group.id)}
                  >
                    {active && <CheckIcon className="chip-glyph" />}
                    {group.label}
                  </button>
                );
              })}
            </div>
            {webSkippedFormats.length > 0 && (
              <p className="muted-sm format-web-note">
                Most browsers cannot decode {webSkippedFormats.map((g) => g.label).join(" or ")}, so
                Standard mode skips those files here. Use Fast mode or the native app for them.
              </p>
            )}
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-heading">Cleanup</h2>

          <div className="setting-row is-inline-action is-keep-rule">
            <span className="setting-title">Default keep rule</span>
            <button
              type="button"
              className="m3-select-trigger keep-rule-trigger"
              aria-label="Edit default keep rule"
              onClick={() => setRuleModalOpen(true)}
            >
              <TuneIcon className="btn-glyph" />
              <span className="m3-select-label">
                {formatKeepRuleSummary(settings.defaultKeepRule)}
              </span>
            </button>
          </div>

          {(() => {
            const actionOptions = [
              ...(supportsTrash ? [{ label: "Trash", value: "trash" }] : []),
              ...(supportsFolderMove ? [{ label: "Folder", value: "folder" }] : []),
              { label: "Delete", value: "permanent" },
            ];
            const effectiveMode = actionOptions.some((o) => o.value === settings.defaultCleanupMode)
              ? settings.defaultCleanupMode
              : actionOptions[0].value;
            return (
              <div className="setting-row is-wrap">
                <span className="setting-title">Cleanup action</span>
                {actionOptions.length > 1 ? (
                  <SegmentedControl
                    ariaLabel="Default cleanup action"
                    value={effectiveMode}
                    onChange={(mode) => update("defaultCleanupMode", mode as CleanupMode)}
                    options={actionOptions}
                  />
                ) : (
                  <span className="muted-sm">
                    {isWeb ? "Read-only in this browser" : "Delete permanently"}
                  </span>
                )}
              </div>
            );
          })()}

          {showAndroidSafToggle && (
            <div className="setting-row is-toggle-row">
              <div className="setting-copy">
                <span className="setting-title">Move to any folder (SAF)</span>
                <span className="setting-sub is-wrap">
                  {mediaMoveHint}
                </span>
              </div>
              <Switch
                checked={settings.androidUseSafMove}
                ariaLabel="Move to any folder using Android SAF"
                onChange={(val) => update("androidUseSafMove", val)}
              />
            </div>
          )}

          {supportsFolderMove &&
            (settings.defaultCleanupMode === "folder" ||
              (!supportsTrash && settings.defaultCleanupMode === "trash")) && (() => {
            const usingSaf =
              (showAndroidSafToggle && settings.androidUseSafMove) ||
              (os === "android" && config.androidStorageMode === "saf");
            const currentLabel = usingSaf
              ? settings.androidSafTreeLabel || "No folder selected"
              : settings.defaultDestination
                ? formatPath(settings.defaultDestination)
                : "No folder selected";
            return (
              <div className="setting-row setting-subrow is-inline-action">
                <div className="setting-copy">
                  <span
                    className="setting-sub is-wrap"
                    title={currentLabel !== "No folder selected" ? currentLabel : undefined}
                  >
                    {currentLabel}
                  </span>
                  {isWeb && !settings.defaultDestination && (
                    <span className="setting-sub is-wrap">
                      Pick a separate folder (e.g. Duplicates); remembered for future sessions
                    </span>
                  )}
                  {showAndroidSafToggle && !usingSaf && (
                    <span className="setting-sub is-wrap">{mediaMoveShortHint}</span>
                  )}
                </div>
                <button type="button" className="m3-btn m3-btn-outlined" onClick={onPickDestination}>
                  <FolderOpenIcon className="btn-glyph" />
                  Choose folder…
                </button>
              </div>
            );
          })()}

          {supportsPruneEmpty && (
            <div className="setting-row">
              <span className="setting-title">Remove empty subfolders</span>
              <Switch
                checked={settings.defaultPruneEmpty}
                ariaLabel="Remove empty subfolders by default"
                onChange={(val) => update("defaultPruneEmpty", val)}
              />
            </div>
          )}
        </section>

        <section className="settings-group">
          <h2 className="settings-heading">About</h2>

          <div className="setting-row is-inline-action">
            <div className="about-brand">
              <AppMark className="about-app-icon" />
              <div className="setting-copy">
                <span className="setting-title">{config.appName}</span>
                <span className="setting-sub is-wrap tabular">Version {appVersion}</span>
              </div>
            </div>
            {!isWeb &&
              (updateResult?.status === "up_to_date" ? (
                <span className="m3-tag update-status-pill" role="status">
                  <CheckIcon className="tag-glyph" />
                  Up to date
                </span>
              ) : updateResult?.status === "available" ? (
                <button
                  type="button"
                  className="m3-btn m3-btn-filled"
                  onClick={() => setUpdateModalOpen(true)}
                >
                  v{updateResult.latestVersion} available
                </button>
              ) : (
                <button
                  type="button"
                  className="m3-btn m3-btn-tonal"
                  disabled={checkingUpdate}
                  onClick={() => void handleCheckUpdates()}
                >
                  {checkingUpdate
                    ? "Checking…"
                    : updateResult?.status === "error"
                      ? "Try again"
                      : "Check for updates"}
                </button>
              ))}
          </div>

          {!isWeb && os === "android" && pendingSelfApk && (
            <div className="setting-row setting-subrow is-wrap pending-apk-row">
              <div className="setting-copy">
                <span className="setting-title">
                  Downloaded {pendingSelfApk.tag} ready to install
                </span>
                {!installPermAllowed && (
                  <span className="setting-sub is-wrap">
                    Allow installing unknown apps for {config.appName} to finish installing.
                  </span>
                )}
              </div>
              <div className="pending-apk-actions">
                <button
                  type="button"
                  className="m3-btn m3-btn-text"
                  disabled={updatingApp}
                  onClick={() => discardPendingApk(pendingSelfApk)}
                >
                  Discard
                </button>
                {!installPermAllowed && (
                  <button
                    type="button"
                    className="m3-btn m3-btn-tonal"
                    onClick={() => {
                      awaitingPermForRef.current = "self";
                      setVerifiedApkPath(pendingSelfApk.filePath);
                      openAndroidInstallSettings();
                    }}
                  >
                    Allow installs
                  </button>
                )}
                <button
                  type="button"
                  className="m3-btn m3-btn-filled"
                  disabled={updatingApp}
                  onClick={() => void verifyAndLaunchPendingSelf(pendingSelfApk)}
                >
                  {updatingApp ? "Verifying…" : "Install APK"}
                </button>
              </div>
            </div>
          )}

          {!isWeb && updateResult?.status === "error" && (
            <div className="setting-row setting-subrow is-wrap update-error-row">
              <p className="danger-note update-error-note">{updateResult.message}</p>
              <button
                type="button"
                className="m3-btn m3-btn-outlined"
                onClick={() => onOpenUrl(releasesUrl)}
              >
                <ExternalLinkIcon className="btn-glyph" />
                Open Releases
              </button>
            </div>
          )}

          {canInstallPwa && onInstallPwa && (
            <div className="setting-row is-inline-action">
              <div className="setting-copy">
                <span className="setting-title">Install web app</span>
                <span className="setting-sub is-wrap">
                  Add {config.appName} to your apps for offline use
                </span>
              </div>
              <button
                type="button"
                className="m3-btn m3-btn-outlined"
                onClick={() => void onInstallPwa()}
              >
                Install
              </button>
            </div>
          )}

          {(canSelfInstall || installedPath) && (
            <div className="setting-row is-inline-action">
              <div className="setting-copy">
                <span className="setting-title">
                  {os === "linux" ? "Install to Applications" : "Install to this PC"}
                </span>
                <span className="setting-sub is-wrap">
                  {installedPath
                    ? `Installed to ${installedPath}`
                    : os === "linux"
                      ? config.desktopInstallSubtitleLinux
                      : config.desktopInstallSubtitleWindows}
                </span>
              </div>
              {installedPath ? (
                <span className="m3-tag">Installed</span>
              ) : (
                <button
                  type="button"
                  className="m3-btn m3-btn-outlined"
                  disabled={installingSelf}
                  onClick={() => void handleInstallClick()}
                >
                  {installingSelf
                    ? "Installing…"
                    : os === "linux"
                      ? "Install"
                      : "Install to this PC"}
                </button>
              )}
            </div>
          )}

          {installError && (
            <div className="setting-row setting-subrow is-wrap">
              <p className="danger-note update-error-note">{installError}</p>
            </div>
          )}

          <div className="setting-row is-inline-action">
            <div className="setting-copy">
              <span className="setting-title">GitHub</span>
              <span className="setting-sub">{config.repoSlug}</span>
            </div>
            <button
              type="button"
              className="m3-btn m3-btn-outlined"
              onClick={() => onOpenUrl(repoUrl)}
            >
              <ExternalLinkIcon className="btn-glyph" />
              Open
            </button>
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-heading">More apps</h2>
          {sisters.map((app) => {
            const installed = !isWeb && installedSisters.includes(app.slug);
            const pendingApk = !isWeb && os === "android" ? pendingApks[app.slug] ?? null : null;
            const launchErr = sisterLaunchError[app.slug];
            return (
              <div key={app.slug}>
                <div className="setting-row is-inline-action">
                  <div className="about-brand">
                    <FamilyAppMark slug={app.slug} className="about-app-icon" />
                    <div className="setting-copy">
                      <span className="setting-title">{app.name}</span>
                      <span className="setting-sub is-wrap">
                        {pendingApk
                          ? `Downloaded ${pendingApk.tag} · Ready to install`
                          : app.shortDesc}
                      </span>
                    </div>
                  </div>
                  {isWeb ? (
                    <button
                      type="button"
                      className="m3-btn m3-btn-tonal"
                      onClick={() => onOpenUrl(app.webUrl)}
                    >
                      <ExternalLinkIcon className="btn-glyph" />
                      Open
                    </button>
                  ) : installed ? (
                    <button
                      type="button"
                      className="m3-btn m3-btn-tonal"
                      onClick={() => void handleLaunchSister(app)}
                    >
                      Open
                    </button>
                  ) : os === "android" && pendingApk ? (
                    <button
                      type="button"
                      className="m3-btn m3-btn-filled"
                      onClick={() => void openSisterModal(app, true)}
                    >
                      Install APK
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="m3-btn m3-btn-tonal"
                      onClick={() => void openSisterModal(app, false)}
                    >
                      Get
                    </button>
                  )}
                </div>
                {launchErr && (
                  <div className="setting-row setting-subrow is-wrap">
                    <p className="danger-note update-error-note">{launchErr}</p>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      </div>

      {!isWeb && updateModalOpen && updateResult?.status === "available" && (
        <Modal
          ariaLabel="Update available"
          onClose={() => {
            if (!updatingApp) setUpdateModalOpen(false);
          }}
        >
          <h2 className="dialog-title">Update available</h2>
          <p className="dialog-sub tabular">
            v{updateResult.currentVersion} → v{updateResult.latestVersion}
            {updateResult.publishedAt
              ? ` · ${new Date(updateResult.publishedAt).toLocaleDateString("en-US", {
                  year: "numeric",
                  month: "short",
                  day: "numeric",
                })}`
              : ""}
          </p>
          {updateResult.notes && <pre className="update-notes">{updateResult.notes}</pre>}

          {updatingApp && (
            <div className="update-progress-box" role="status">
              <div className="update-progress-meta tabular">
                <span>{updateProgress.phase || "Downloading update"}</span>
                {updateProgress.total > 0 && (
                  <span>
                    {formatBytes(updateProgress.done)} / {formatBytes(updateProgress.total)}
                  </span>
                )}
              </div>
              <div className="m3-linear-track">
                <div
                  className={`m3-linear-bar ${updateProgress.total > 0 ? "" : "is-indeterminate"}`}
                  style={
                    updateProgress.total > 0
                      ? {
                          width: `${Math.min(100, (updateProgress.done / updateProgress.total) * 100)}%`,
                        }
                      : undefined
                  }
                />
              </div>
            </div>
          )}

          {updateInstallError && <p className="danger-note">{updateInstallError}</p>}

          {needsInstallPerm && verifiedApkPath && (
            <div className="update-status-box">
              <p className="muted-sm">
                Update verified. Allow installing unknown apps for {config.appName}, then tap Install now.
              </p>
            </div>
          )}

          {updateInstallResult && (
            <div className="update-status-box">
              <p className="muted-sm">{updateInstallResult.message}</p>
              {updateInstallResult.command && (
                <div className="update-cmd-row">
                  <code className="update-cmd-code">{updateInstallResult.command}</code>
                  {onCopyText && (
                    <button
                      type="button"
                      className="m3-btn m3-btn-tonal"
                      onClick={() => {
                        void onCopyText(updateInstallResult.command!).then((ok) => {
                          if (ok) setCopiedCommand(true);
                        });
                      }}
                    >
                      {copiedCommand ? <CheckIcon className="btn-glyph" /> : <CopyIcon className="btn-glyph" />}
                      {copiedCommand ? "Copied" : "Copy"}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="dialog-actions">
            <button
              type="button"
              className="m3-btn m3-btn-text"
              disabled={updatingApp}
              onClick={() => setUpdateModalOpen(false)}
            >
              {updateInstallResult ? "Close" : "Later"}
            </button>
            <button
              type="button"
              className="m3-btn m3-btn-outlined"
              disabled={updatingApp}
              onClick={() => onOpenUrl(updateResult.url)}
            >
              <ExternalLinkIcon className="btn-glyph" />
              Open release
            </button>
            {os === "android" && (verifiedApkPath || pendingSelfApk?.tag === updateResult.tag) ? (
              <>
                {(needsInstallPerm || !installPermAllowed) && (
                  <button
                    type="button"
                    className="m3-btn m3-btn-tonal"
                    onClick={() => {
                      awaitingPermForRef.current = "self";
                      if (!verifiedApkPath && pendingSelfApk) {
                        setVerifiedApkPath(pendingSelfApk.filePath);
                      }
                      openAndroidInstallSettings();
                    }}
                  >
                    Allow installs
                  </button>
                )}
                <button
                  type="button"
                  className="m3-btn m3-btn-filled"
                  disabled={updatingApp}
                  onClick={() => {
                    if (verifiedApkPath && verifiedPathsSetRef.current.has(verifiedApkPath)) {
                      launchVerifiedApk(verifiedApkPath);
                    } else if (pendingSelfApk) {
                      void verifyAndLaunchPendingSelf(pendingSelfApk);
                    }
                  }}
                >
                  {updatingApp ? "Verifying…" : "Install APK"}
                </button>
              </>
            ) : !updateInstallResult ? (
              <button
                type="button"
                className="m3-btn m3-btn-filled"
                disabled={updatingApp}
                onClick={() => void handleDownloadAndUpdate()}
              >
                {updatingApp
                  ? "Updating…"
                  : os === "android" && pendingSelfApk?.tag === updateResult.tag
                    ? "Install downloaded APK"
                    : "Download & update"}
              </button>
            ) : null}
          </div>
        </Modal>
      )}

      {!isWeb && sisterModalApp && (
        <Modal
          ariaLabel={sisterModalApp.name}
          onClose={() => {
            if (!sisterInstalling) setSisterModalApp(null);
          }}
        >
          <div className="sister-modal-header">
            <FamilyAppMark slug={sisterModalApp.slug} className="about-app-icon" />
            <div className="setting-copy">
              <h2 className="dialog-title">{sisterModalApp.name}</h2>
              <p className="dialog-sub">{sisterModalApp.shortDesc}</p>
            </div>
          </div>

          {sisterLoadingRelease && (
            <p className="muted-sm">Checking latest release…</p>
          )}

          {sisterRelease?.status === "ok" && (
            <>
              <p className="dialog-sub tabular">
                v{sisterRelease.latestVersion}
                {sisterRelease.publishedAt
                  ? ` · ${new Date(sisterRelease.publishedAt).toLocaleDateString("en-US", {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                    })}`
                  : ""}
              </p>
              {sisterRelease.notes && <pre className="update-notes">{sisterRelease.notes}</pre>}
            </>
          )}

          {sisterRelease?.status === "error" && !sisterPendingApk && (
            <p className="danger-note">{sisterRelease.message}</p>
          )}

          {sisterInstalling && (
            <div className="update-progress-box" role="status">
              <div className="update-progress-meta tabular">
                <span>{sisterProgress.phase || "Downloading app"}</span>
                {sisterProgress.total > 0 && (
                  <span>
                    {formatBytes(sisterProgress.done)} / {formatBytes(sisterProgress.total)}
                  </span>
                )}
              </div>
              <div className="m3-linear-track">
                <div
                  className={`m3-linear-bar ${sisterProgress.total > 0 ? "" : "is-indeterminate"}`}
                  style={
                    sisterProgress.total > 0
                      ? {
                          width: `${Math.min(100, (sisterProgress.done / sisterProgress.total) * 100)}%`,
                        }
                      : undefined
                  }
                />
              </div>
            </div>
          )}

          {sisterError && <p className="danger-note">{sisterError}</p>}

          {os === "android" && (sisterNeedsInstallPerm || (sisterPendingApk && !installPermAllowed)) && (
            <div className="update-status-box">
              <p className="muted-sm">
                Downloaded {sisterPendingApk?.tag ?? ""} ready to install. Allow installing unknown
                apps for {config.appName}, then tap Install APK.
              </p>
            </div>
          )}

          {sisterInstallResult && (
            <div className="update-status-box">
              <p className="muted-sm">{sisterInstallResult.message}</p>
              {sisterInstallResult.command && (
                <div className="update-cmd-row">
                  <code className="update-cmd-code">{sisterInstallResult.command}</code>
                  {onCopyText && (
                    <button
                      type="button"
                      className="m3-btn m3-btn-tonal"
                      onClick={() => {
                        void onCopyText(sisterInstallResult.command!).then((ok) => {
                          if (ok) setSisterCopiedCommand(true);
                        });
                      }}
                    >
                      {sisterCopiedCommand ? (
                        <CheckIcon className="btn-glyph" />
                      ) : (
                        <CopyIcon className="btn-glyph" />
                      )}
                      {sisterCopiedCommand ? "Copied" : "Copy"}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="dialog-actions">
            <button
              type="button"
              className="m3-btn m3-btn-text"
              disabled={sisterInstalling}
              onClick={() => setSisterModalApp(null)}
            >
              {sisterInstallResult ? "Close" : "Later"}
            </button>
            <button
              type="button"
              className="m3-btn m3-btn-outlined"
              disabled={sisterInstalling}
              onClick={() =>
                onOpenUrl(
                  sisterRelease?.status === "ok"
                    ? sisterRelease.url
                    : releasesUrlFor(sisterModalApp.repoSlug)
                )
              }
            >
              <ExternalLinkIcon className="btn-glyph" />
              Open release
            </button>
            {os === "android" ? (
              sisterPendingApk || sisterVerifiedApkPath ? (
                <>
                  {sisterPendingApk && !sisterInstalling && (
                    <button
                      type="button"
                      className="m3-btn m3-btn-text"
                      onClick={() => discardPendingApk(sisterPendingApk)}
                    >
                      Discard
                    </button>
                  )}
                  {(sisterNeedsInstallPerm || !installPermAllowed) && (
                    <button
                      type="button"
                      className="m3-btn m3-btn-tonal"
                      onClick={() => {
                        awaitingPermForRef.current = sisterModalApp.slug;
                        if (!sisterVerifiedApkPath && sisterPendingApk) {
                          setSisterVerifiedApkPath(sisterPendingApk.filePath);
                        }
                        openAndroidInstallSettings();
                      }}
                    >
                      Allow installs
                    </button>
                  )}
                  <button
                    type="button"
                    className="m3-btn m3-btn-filled"
                    disabled={sisterInstalling}
                    onClick={() => {
                      if (
                        sisterVerifiedApkPath &&
                        verifiedPathsSetRef.current.has(sisterVerifiedApkPath)
                      ) {
                        launchSisterApk(sisterVerifiedApkPath);
                      } else if (sisterPendingApk) {
                        void verifyAndLaunchPendingSister(sisterModalApp, sisterPendingApk);
                      }
                    }}
                  >
                    {sisterInstalling ? "Verifying…" : "Install APK"}
                  </button>
                </>
              ) : sisterRelease?.status === "ok" ? (
                <button
                  type="button"
                  className="m3-btn m3-btn-filled"
                  disabled={sisterInstalling}
                  onClick={() => void handleInstallSisterApp()}
                >
                  {sisterInstalling ? "Downloading…" : "Download & install"}
                </button>
              ) : null
            ) : sisterInstallResult?.status === "installed" ||
              installedSisters.includes(sisterModalApp.slug) ? (
              <button
                type="button"
                className="m3-btn m3-btn-filled"
                onClick={() => void handleLaunchSister(sisterModalApp)}
              >
                Open
              </button>
            ) : !sisterInstallResult && sisterRelease?.status === "ok" ? (
              <button
                type="button"
                className="m3-btn m3-btn-filled"
                disabled={sisterInstalling}
                onClick={() => void handleInstallSisterApp()}
              >
                {sisterInstalling ? "Installing…" : "Download & install"}
              </button>
            ) : null}
          </div>
        </Modal>
      )}

      {resetOpen && (
        <Modal ariaLabel="Reset settings" onClose={() => setResetOpen(false)}>
          <h2 className="dialog-title">Reset all settings?</h2>
          <p className="muted-sm">
            Theme, formats, keep rule and cleanup folder return to their defaults. Your files and
            scan results are not affected.
          </p>
          <div className="dialog-actions">
            <button type="button" className="m3-btn m3-btn-text" onClick={() => setResetOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="m3-btn m3-btn-filled"
              onClick={() => {
                setResetOpen(false);
                onChange(createDefaultSettings(config));
              }}
            >
              Reset
            </button>
          </div>
        </Modal>
      )}

      {formatsHelpOpen && (
        <Modal ariaLabel={config.formatHelpTitle} onClose={() => setFormatsHelpOpen(false)}>
          <h2 className="dialog-title">{config.formatHelpTitle}</h2>
          <div className="compare-help-list">
            {config.formatGroups.map((fmt) => (
              <div key={fmt.id} className="compare-help-item">
                <div className="format-help-row">
                  <span className="m3-tag">{fmt.label}</span>
                  <code className="format-ext-list">
                    {fmt.extensions.length > 0
                      ? fmt.extensions.map((e) => `.${e}`).join(", ")
                      : "All other extensions & extensionless files"}
                  </code>
                </div>
                <p>{fmt.description}</p>
              </div>
            ))}
          </div>
          <p className="muted-sm">{config.formatHelpNote}</p>
          <div className="dialog-actions">
            <button
              type="button"
              className="m3-btn m3-btn-filled"
              onClick={() => setFormatsHelpOpen(false)}
            >
              Got it
            </button>
          </div>
        </Modal>
      )}

      {ruleModalOpen && (
        <KeepRuleModal
          value={settings.defaultKeepRule}
          detailsLabel={config.detailsLabel}
          onClose={() => setRuleModalOpen(false)}
          onApply={(nextRule) => {
            setRuleModalOpen(false);
            update("defaultKeepRule", nextRule);
          }}
        />
      )}
    </div>
  );
}
