import type { Photo } from "./rules.ts";

export type RootFolder = {
  path: string;
  protected: boolean;
  label?: string;
};

export type ScanReport = {
  groups: Photo[][];
  errors: string[];
  count: number;
  /** Ids actually moved or deleted (cleanup reports only). */
  removed?: number[];
};

export type ProgressSnapshot = {
  phase: string;
  done: number;
  total: number;
};

export type PlatformInfo = {
  version: string;
  os: string;
  arch?: string;
  install_kind?: string;
  is_mobile: boolean;
  supports_trash: boolean;
  supports_folder_move: boolean;
  supports_prune_empty: boolean;
  supports_open_folder: boolean;
  supports_native_picker: boolean;
  can_self_install: boolean;
  suggested_folders: string[];
};

export type DirectoryListing = {
  current: string;
  parent: string | null;
  entries: { name: string; path: string }[];
  image_count: number;
};

export type AudioMetadata = {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  duration_ms: number;
  sample_rate: number;
  bit_depth?: number | null;
  bitrate_kbps?: number | null;
  channels: number;
  cover_data_url?: string | null;
};

export function createDefaultPlatformInfo(
  version: string,
  os = "windows",
  arch = "x64",
  installKind = "windows_portable"
): PlatformInfo {
  return {
    version,
    os,
    arch,
    install_kind: installKind,
    is_mobile: false,
    supports_trash: true,
    supports_folder_move: true,
    supports_prune_empty: true,
    supports_open_folder: true,
    supports_native_picker: true,
    can_self_install: false,
    suggested_folders: [],
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatDate(timestampMs: number): string {
  return new Date(timestampMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Strip Windows verbatim path prefixes (`\\?\` / `\\?\UNC\`) for clean UI display. */
export function formatPath(raw: string): string {
  if (raw.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${raw.slice(8)}`;
  }
  if (raw.startsWith("\\\\?\\")) {
    return raw.slice(4);
  }
  return raw;
}

/** Split a real path into its final name segment, parent directory, and clean full path. */
export function splitPathDisplay(raw: string): { name: string; parent: string; full: string } {
  const full = formatPath(raw).replace(/[\\/]+$/, "");
  const lastSep = Math.max(full.lastIndexOf("/"), full.lastIndexOf("\\"));
  if (lastSep <= 0) {
    return { name: full, parent: "", full };
  }
  return {
    name: full.slice(lastSep + 1),
    parent: full.slice(0, lastSep),
    full,
  };
}

/** Insert zero-width break opportunities after path separators so long paths wrap cleanly. */
export function formatWrappablePath(raw: string): string {
  return formatPath(raw).replace(/([\\/])/g, "$1\u200b");
}

export function getFileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

/** True when both paths are the same folder or one contains the other. */
export function pathsOverlap(a: string, b: string, ignoreCase: boolean): boolean {
  const normalize = (raw: string) => {
    const clean = `${formatPath(raw).replace(/\\/g, "/").replace(/\/+$/, "")}/`;
    return ignoreCase ? clean.toLowerCase() : clean;
  };
  const [x, y] = [normalize(a), normalize(b)];
  return x.startsWith(y) || y.startsWith(x);
}
