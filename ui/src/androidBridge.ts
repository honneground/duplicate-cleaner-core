import type { ProgressSnapshot, RootFolder, ScanReport } from "./types.ts";

export type AndroidMediaCleanupResult = {
  ok: boolean;
  count: number;
  skipped: number;
  cancelled: boolean;
  error: string;
};

export type AndroidSafFolderResult = {
  uri: string;
  label: string;
  cancelled: boolean;
};

export type AndroidUpdateProgress = {
  phase: string;
  done: number;
  total: number;
};

export type AndroidUpdateDownloadResult = {
  ok: boolean;
  slug?: string;
  tag?: string;
  assetName?: string;
  filePath: string;
  sumsText: string;
  sigB64: string;
  error: string;
};

export type PendingAndroidApk = {
  slug: string;
  tag: string;
  assetName: string;
  filePath: string;
  sumsText: string;
  sigB64: string;
};

declare global {
  interface Window {
    AndroidSystemBars?: {
      setTheme?: (surfaceHex: string, isDark: boolean) => void;
      hasPhotoAccess?: () => boolean;
      requestPhotoAccess?: () => void;
      supportsTrash?: () => boolean;
      apiLevel?: () => number;
      copyText?: (text: string) => boolean;
      openUrl?: (url: string) => boolean;
      openFolder?: (path: string) => boolean;
      pickSafFolder?: () => void;
      mediaCleanup?: (pathsJson: string, mode: string) => void;
      mediaMoveToFolder?: (pathsJson: string, targetPath: string) => void;
      mediaSafMove?: (pathsJson: string, treeUri: string) => void;
      scanMediaPaths?: (pathsJson: string) => void;
      startSafScan?: (rootsJson: string, optionsJson: string) => void;
      getSafProgress?: () => string;
      cancelSafOperation?: () => void;
      runSafCleanup?: (
        idsJson: string,
        actionKind: string,
        destTreeUri: string,
        pruneEmpty: boolean
      ) => void;
      canInstallUpdates?: () => boolean;
      openInstallPermissionSettings?: () => void;
      isAppInstalled?: (packageName: string) => boolean;
      launchApp?: (packageName: string) => boolean;
      downloadUpdate?: (tag: string, assetName: string) => void;
      downloadReleaseApk?: (slug: string, tag: string, assetName: string) => void;
      getPendingUpdateApks?: () => string;
      installUpdateApk?: (filePath: string) => string;
      deleteUpdateFile?: (filePath: string) => void;
    };
  }
}

export function setAndroidSystemBarsTheme(surfaceHex: string, isDark: boolean): void {
  try {
    window.AndroidSystemBars?.setTheme?.(surfaceHex, isDark);
  } catch {
    // Ignore when bridge is unavailable or host rejects theme updates.
  }
}

export function hasAndroidPhotoAccess(): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.hasPhotoAccess !== "function") return true;
    return Boolean(bridge.hasPhotoAccess());
  } catch {
    return true;
  }
}

export function requestAndroidPhotoAccess(): void {
  try {
    window.AndroidSystemBars?.requestPhotoAccess?.();
  } catch {
    // Ignore when bridge is unavailable.
  }
}

export function androidSupportsTrash(): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.supportsTrash !== "function") return true;
    return Boolean(bridge.supportsTrash());
  } catch {
    return true;
  }
}

export function getAndroidApiLevel(): number {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.apiLevel !== "function") return 0;
    const level = Number(bridge.apiLevel());
    return Number.isFinite(level) ? level : 0;
  } catch {
    return 0;
  }
}

export function isAndroidScopedStorage(): boolean {
  return getAndroidApiLevel() >= 30;
}

export function isAndroidMediaStoreFolderPath(rawPath: string): boolean {
  const cleaned = rawPath.replace(/\\/g, "/").trim().replace(/\/+$/, "");
  let withoutPrefix: string;
  if (cleaned === "/storage/emulated/0" || cleaned === "/sdcard") {
    return false;
  } else if (cleaned.startsWith("/storage/emulated/0/")) {
    withoutPrefix = cleaned.slice("/storage/emulated/0/".length);
  } else if (cleaned.startsWith("/sdcard/")) {
    withoutPrefix = cleaned.slice("/sdcard/".length);
  } else {
    withoutPrefix = cleaned.replace(/^\/+/, "");
  }
  if (!withoutPrefix) return false;
  const segments = withoutPrefix.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((s) => s === "." || s === ".." || s.includes("\0"))) return false;
  const root = segments[0].toLowerCase();
  return root === "pictures" || root === "dcim";
}

export function isAndroidAudioMediaStoreFolderPath(rawPath: string): boolean {
  const cleaned = rawPath.replace(/\\/g, "/").trim().replace(/\/+$/, "");
  let withoutPrefix: string;
  if (cleaned === "/storage/emulated/0" || cleaned === "/sdcard") {
    return false;
  } else if (cleaned.startsWith("/storage/emulated/0/")) {
    withoutPrefix = cleaned.slice("/storage/emulated/0/".length);
  } else if (cleaned.startsWith("/sdcard/")) {
    withoutPrefix = cleaned.slice("/sdcard/".length);
  } else {
    withoutPrefix = cleaned.replace(/^\/+/, "");
  }
  if (!withoutPrefix) return false;
  const segments = withoutPrefix.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((s) => s === "." || s === ".." || s.includes("\0"))) return false;
  const root = segments[0].toLowerCase();
  return (
    root === "music" ||
    root === "podcasts" ||
    root === "audiobooks" ||
    root === "recordings" ||
    root === "alarms" ||
    root === "notifications" ||
    root === "ringtones"
  );
}

export function copyAndroidText(text: string): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.copyText !== "function") return false;
    return Boolean(bridge.copyText(text));
  } catch {
    return false;
  }
}

export function openAndroidUrl(url: string): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.openUrl !== "function") return false;
    return Boolean(bridge.openUrl(url));
  } catch {
    return false;
  }
}

export function openAndroidFolder(path: string): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.openFolder !== "function") return false;
    return Boolean(bridge.openFolder(path));
  } catch {
    return false;
  }
}

export function hasAndroidMediaCleanup(): boolean {
  try {
    return typeof window.AndroidSystemBars?.mediaCleanup === "function";
  } catch {
    return false;
  }
}

export function hasAndroidSafScanner(): boolean {
  try {
    return typeof window.AndroidSystemBars?.startSafScan === "function";
  } catch {
    return false;
  }
}

export function pickAndroidSafFolder(): Promise<AndroidSafFolderResult> {
  return new Promise((resolve) => {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.pickSafFolder !== "function") {
      resolve({ uri: "", label: "", cancelled: true });
      return;
    }

    const onResult = (event: Event) => {
      window.removeEventListener("android-saf-folder", onResult);
      const detail = (event as CustomEvent<Partial<AndroidSafFolderResult>>).detail;
      resolve({
        uri: typeof detail?.uri === "string" ? detail.uri : "",
        label: typeof detail?.label === "string" ? detail.label : "",
        cancelled: Boolean(detail?.cancelled),
      });
    };

    window.addEventListener("android-saf-folder", onResult);
    try {
      bridge.pickSafFolder();
    } catch {
      window.removeEventListener("android-saf-folder", onResult);
      resolve({ uri: "", label: "", cancelled: true });
    }
  });
}

export function startAndroidSafScan(
  roots: RootFolder[],
  options: {
    include_subfolders: boolean;
    extensions: string[];
    excluded_extensions: string[];
    include_hidden: boolean;
    min_size: number;
    mode?: "standard" | "fast";
    compare?: string[];
  }
): Promise<ScanReport> {
  return new Promise((resolve, reject) => {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.startSafScan !== "function") {
      reject(new Error("Android SAF scanner is unavailable"));
      return;
    }

    const onDone = (event: Event) => {
      window.removeEventListener("android-saf-scan-done", onDone);
      const detail = (event as CustomEvent<{ ok?: boolean; report?: ScanReport; error?: string }>).detail;
      if (detail?.ok && detail.report) {
        resolve(detail.report);
      } else {
        reject(new Error(detail?.error || "Scan failed"));
      }
    };

    window.addEventListener("android-saf-scan-done", onDone);
    try {
      bridge.startSafScan(JSON.stringify(roots), JSON.stringify(options));
    } catch (err) {
      window.removeEventListener("android-saf-scan-done", onDone);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function getAndroidSafProgress(): ProgressSnapshot | null {
  try {
    const raw = window.AndroidSystemBars?.getSafProgress?.();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ProgressSnapshot>;
    return {
      phase: typeof parsed.phase === "string" ? parsed.phase : "",
      done: typeof parsed.done === "number" ? parsed.done : 0,
      total: typeof parsed.total === "number" ? parsed.total : 0,
    };
  } catch {
    return null;
  }
}

export function cancelAndroidSafOperation(): void {
  try {
    window.AndroidSystemBars?.cancelSafOperation?.();
  } catch {
    // Ignore when unavailable.
  }
}

export function runAndroidSafCleanup(
  ids: number[],
  actionKind: "permanent" | "folder",
  destTreeUri: string,
  pruneEmpty: boolean
): Promise<ScanReport> {
  return new Promise((resolve, reject) => {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.runSafCleanup !== "function") {
      reject(new Error("Android SAF cleanup is unavailable"));
      return;
    }

    const onDone = (event: Event) => {
      window.removeEventListener("android-saf-cleanup-done", onDone);
      const detail = (event as CustomEvent<{ ok?: boolean; report?: ScanReport; error?: string }>).detail;
      if (detail?.ok && detail.report) {
        resolve(detail.report);
      } else {
        reject(new Error(detail?.error || "Cleanup failed"));
      }
    };

    window.addEventListener("android-saf-cleanup-done", onDone);
    try {
      bridge.runSafCleanup(JSON.stringify(ids), actionKind, destTreeUri, pruneEmpty);
    } catch (err) {
      window.removeEventListener("android-saf-cleanup-done", onDone);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function awaitMediaCleanupEvent(
  invokeBridge: (bridge: NonNullable<Window["AndroidSystemBars"]>) => void,
  unavailableMessage: string
): Promise<AndroidMediaCleanupResult> {
  return new Promise((resolve) => {
    const bridge = window.AndroidSystemBars;
    if (!bridge) {
      resolve({
        ok: false,
        count: 0,
        skipped: 0,
        cancelled: false,
        error: unavailableMessage,
      });
      return;
    }

    const onResult = (event: Event) => {
      window.removeEventListener("android-media-cleanup", onResult);
      const detail = (event as CustomEvent<Partial<AndroidMediaCleanupResult>>).detail;
      resolve({
        ok: Boolean(detail?.ok),
        count: typeof detail?.count === "number" ? detail.count : 0,
        skipped: typeof detail?.skipped === "number" ? detail.skipped : 0,
        cancelled: Boolean(detail?.cancelled),
        error: typeof detail?.error === "string" ? detail.error : "",
      });
    };

    window.addEventListener("android-media-cleanup", onResult);
    try {
      invokeBridge(bridge);
    } catch (err) {
      window.removeEventListener("android-media-cleanup", onResult);
      resolve({
        ok: false,
        count: 0,
        skipped: 0,
        cancelled: false,
        error: String(err),
      });
    }
  });
}

export function runAndroidMediaCleanup(
  paths: string[],
  mode: "trash" | "permanent"
): Promise<AndroidMediaCleanupResult> {
  return awaitMediaCleanupEvent((bridge) => {
    if (typeof bridge.mediaCleanup !== "function") {
      throw new Error("Android media cleanup is unavailable");
    }
    bridge.mediaCleanup(JSON.stringify(paths), mode);
  }, "Android media cleanup is unavailable");
}

export function runAndroidMediaMove(
  paths: string[],
  targetPath: string
): Promise<AndroidMediaCleanupResult> {
  return awaitMediaCleanupEvent((bridge) => {
    if (typeof bridge.mediaMoveToFolder !== "function") {
      throw new Error("Android MediaStore folder move is unavailable");
    }
    bridge.mediaMoveToFolder(JSON.stringify(paths), targetPath);
  }, "Android MediaStore folder move is unavailable");
}

export function runAndroidSafMove(
  paths: string[],
  treeUri: string
): Promise<AndroidMediaCleanupResult> {
  return awaitMediaCleanupEvent((bridge) => {
    if (typeof bridge.mediaSafMove !== "function") {
      throw new Error("Android SAF folder move is unavailable");
    }
    bridge.mediaSafMove(JSON.stringify(paths), treeUri);
  }, "Android SAF folder move is unavailable");
}

export function notifyAndroidMediaScan(paths: string[]): void {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.scanMediaPaths !== "function" || paths.length === 0) return;
    bridge.scanMediaPaths(JSON.stringify(paths));
  } catch {
    // Best-effort refresh for Android 10 and below Gallery index.
  }
}

export function canAndroidInstallUpdates(): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.canInstallUpdates !== "function") return false;
    return Boolean(bridge.canInstallUpdates());
  } catch {
    return false;
  }
}

export function openAndroidInstallSettings(): void {
  try {
    window.AndroidSystemBars?.openInstallPermissionSettings?.();
  } catch {
    // Ignore when bridge is unavailable.
  }
}

export function isAndroidAppInstalled(packageName: string): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.isAppInstalled !== "function") return false;
    return Boolean(bridge.isAppInstalled(packageName));
  } catch {
    return false;
  }
}

export function launchAndroidApp(packageName: string): boolean {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.launchApp !== "function") return false;
    return Boolean(bridge.launchApp(packageName));
  } catch {
    return false;
  }
}

export function getPendingAndroidApks(): PendingAndroidApk[] {
  try {
    const raw = window.AndroidSystemBars?.getPendingUpdateApks?.();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PendingAndroidApk =>
        Boolean(item) &&
        typeof item.slug === "string" &&
        typeof item.tag === "string" &&
        typeof item.assetName === "string" &&
        typeof item.filePath === "string" &&
        typeof item.sumsText === "string" &&
        typeof item.sigB64 === "string"
    );
  } catch {
    return [];
  }
}

export function downloadAndroidReleaseApk(
  slug: string,
  tag: string,
  assetName: string,
  onProgress: (p: AndroidUpdateProgress) => void
): Promise<AndroidUpdateDownloadResult> {
  return new Promise((resolve) => {
    const bridge = window.AndroidSystemBars;
    const hasGeneralized = typeof bridge?.downloadReleaseApk === "function";
    const hasLegacy = typeof bridge?.downloadUpdate === "function";
    if (!bridge || (!hasGeneralized && !hasLegacy)) {
      resolve({
        ok: false,
        filePath: "",
        sumsText: "",
        sigB64: "",
        error: "Android in-app downloader is unavailable",
      });
      return;
    }

    const onProgEvent = (event: Event) => {
      const detail = (event as CustomEvent<Partial<AndroidUpdateProgress>>).detail;
      onProgress({
        phase: typeof detail?.phase === "string" ? detail.phase : "Downloading APK",
        done: typeof detail?.done === "number" ? detail.done : 0,
        total: typeof detail?.total === "number" ? detail.total : 0,
      });
    };

    const onDone = (event: Event) => {
      const detail = (event as CustomEvent<Partial<AndroidUpdateDownloadResult>>).detail;
      if (detail?.slug && detail.slug !== slug) return;
      window.removeEventListener("android-update-progress", onProgEvent);
      window.removeEventListener("android-update-downloaded", onDone);
      resolve({
        ok: Boolean(detail?.ok),
        slug: typeof detail?.slug === "string" ? detail.slug : slug,
        tag: typeof detail?.tag === "string" ? detail.tag : tag,
        assetName: typeof detail?.assetName === "string" ? detail.assetName : assetName,
        filePath: typeof detail?.filePath === "string" ? detail.filePath : "",
        sumsText: typeof detail?.sumsText === "string" ? detail.sumsText : "",
        sigB64: typeof detail?.sigB64 === "string" ? detail.sigB64 : "",
        error: typeof detail?.error === "string" ? detail.error : "",
      });
    };

    window.addEventListener("android-update-progress", onProgEvent);
    window.addEventListener("android-update-downloaded", onDone);
    try {
      if (hasGeneralized) {
        bridge.downloadReleaseApk!(slug, tag, assetName);
      } else {
        bridge.downloadUpdate!(tag, assetName);
      }
    } catch (err) {
      window.removeEventListener("android-update-progress", onProgEvent);
      window.removeEventListener("android-update-downloaded", onDone);
      resolve({
        ok: false,
        filePath: "",
        sumsText: "",
        sigB64: "",
        error: String(err),
      });
    }
  });
}

export function downloadAndroidUpdate(
  tag: string,
  assetName: string,
  onProgress: (p: AndroidUpdateProgress) => void
): Promise<AndroidUpdateDownloadResult> {
  return new Promise((resolve) => {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.downloadUpdate !== "function") {
      resolve({
        ok: false,
        filePath: "",
        sumsText: "",
        sigB64: "",
        error: "Android in-app updater is unavailable",
      });
      return;
    }

    const onProgEvent = (event: Event) => {
      const detail = (event as CustomEvent<Partial<AndroidUpdateProgress>>).detail;
      onProgress({
        phase: typeof detail?.phase === "string" ? detail.phase : "Downloading update",
        done: typeof detail?.done === "number" ? detail.done : 0,
        total: typeof detail?.total === "number" ? detail.total : 0,
      });
    };

    const onDone = (event: Event) => {
      window.removeEventListener("android-update-progress", onProgEvent);
      window.removeEventListener("android-update-downloaded", onDone);
      const detail = (event as CustomEvent<Partial<AndroidUpdateDownloadResult>>).detail;
      resolve({
        ok: Boolean(detail?.ok),
        filePath: typeof detail?.filePath === "string" ? detail.filePath : "",
        sumsText: typeof detail?.sumsText === "string" ? detail.sumsText : "",
        sigB64: typeof detail?.sigB64 === "string" ? detail.sigB64 : "",
        error: typeof detail?.error === "string" ? detail.error : "",
      });
    };

    window.addEventListener("android-update-progress", onProgEvent);
    window.addEventListener("android-update-downloaded", onDone);
    try {
      bridge.downloadUpdate(tag, assetName);
    } catch (err) {
      window.removeEventListener("android-update-progress", onProgEvent);
      window.removeEventListener("android-update-downloaded", onDone);
      resolve({
        ok: false,
        filePath: "",
        sumsText: "",
        sigB64: "",
        error: String(err),
      });
    }
  });
}

export function installAndroidApk(filePath: string): string {
  try {
    const bridge = window.AndroidSystemBars;
    if (!bridge || typeof bridge.installUpdateApk !== "function") {
      return "error:Android APK installer is unavailable";
    }
    return String(bridge.installUpdateApk(filePath));
  } catch (err) {
    return `error:${String(err)}`;
  }
}

export function deleteAndroidUpdateFile(filePath: string): void {
  try {
    window.AndroidSystemBars?.deleteUpdateFile?.(filePath);
  } catch {
    // Best-effort cleanup of unverified APK.
  }
}
