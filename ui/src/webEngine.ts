import type { Photo } from "./rules.ts";
import type { ScanMode } from "./settings.ts";
import { hasMultipleFrames, isDeepColorPng, sniffImageType } from "./webImage.ts";
import {
  imageFormatName,
  readColorProfile,
  readPhotoDetails,
  readPhotoInfo,
  type InfoItem,
} from "./webImageInfo.ts";
import { getFileExtension, type PlatformInfo, type ProgressSnapshot, type RootFolder, type ScanReport } from "./types.ts";

interface WebFileSystemHandle {
  readonly kind: "file" | "directory";
  readonly name: string;
  isSameEntry(other: WebFileSystemHandle): Promise<boolean>;
  queryPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<"granted" | "denied" | "prompt">;
  requestPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<"granted" | "denied" | "prompt">;
}

interface WebFileSystemWritableStream {
  write(data: BufferSource | Blob | string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface WebFileSystemFileHandle extends WebFileSystemHandle {
  readonly kind: "file";
  getFile(): Promise<File>;
  createWritable(): Promise<WebFileSystemWritableStream>;
}

interface WebFileSystemDirectoryHandle extends WebFileSystemHandle {
  readonly kind: "directory";
  values(): AsyncIterableIterator<WebFileSystemHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<WebFileSystemFileHandle>;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<WebFileSystemDirectoryHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  resolve?(possibleDescendant: WebFileSystemHandle): Promise<string[] | null>;
}

type ShowDirectoryPickerOptions = {
  id?: string;
  mode?: "read" | "readwrite";
  startIn?:
    | "desktop"
    | "documents"
    | "downloads"
    | "music"
    | "pictures"
    | "videos"
    | WebFileSystemHandle;
};

type ShowDirectoryPickerFn = (
  options?: ShowDirectoryPickerOptions
) => Promise<WebFileSystemDirectoryHandle>;

export type WebCapabilities = {
  isMobileBrowser: boolean;
  supportsFileSystemAccess: boolean;
  readOnly: boolean;
  platformInfo: (version: string) => PlatformInfo;
};

type WebFileEntry = {
  id: number;
  photo: Photo;
  rank: number;
  rootKey: string;
  file: File;
  fileHandle?: WebFileSystemFileHandle;
  parentHandle?: WebFileSystemDirectoryHandle;
  dirChain: WebFileSystemDirectoryHandle[];
  fileName: string;
  hashHex: string;
  exactFile: boolean;
};

export type WebStandardFingerprintFn = (
  file: File,
  compare: ReadonlySet<string>
) => Promise<{ hashHex: string; width?: number; height?: number; frames?: number }>;

type WebSession = {
  exactFile: boolean;
  compare: ReadonlySet<string>;
  standardFingerprint?: WebStandardFingerprintFn;
  entriesById: Map<number, WebFileEntry>;
  groups: WebFileEntry[][];
  rootHandles: Map<string, WebFileSystemDirectoryHandle>;
};

const QUICK_SAMPLE_BYTES = 4096;

const rootHandles = new Map<string, WebFileSystemDirectoryHandle>();
const readOnlyFiles = new Map<string, File[]>();
const destHandles = new Map<string, WebFileSystemDirectoryHandle>();
let currentSession: WebSession | null = null;
let nextId = 1;
let activeDbName = "duplicate-image-cleaner-web";
let activePickerPrefix = "dic";

export function configureWebEngine(slug: string): void {
  activeDbName = `${slug}-web`;
  const initials = slug
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .map((part) => part[0].toLowerCase())
    .join("");
  activePickerPrefix = initials || "dc";
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function getWebCapabilities(): WebCapabilities {
  if (typeof window === "undefined") {
    return {
      isMobileBrowser: false,
      supportsFileSystemAccess: false,
      readOnly: true,
      platformInfo: (version) => ({
        version,
        os: "web",
        is_mobile: false,
        supports_trash: false,
        supports_folder_move: false,
        supports_prune_empty: false,
        supports_open_folder: false,
        supports_native_picker: true,
        can_self_install: false,
        suggested_folders: [],
      }),
    };
  }

  const ua = navigator.userAgent || "";
  const isTouchMac = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  const isMobileBrowser = /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || isTouchMac;
  const hasPicker =
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker ===
    "function";
  const supportsFileSystemAccess = !isMobileBrowser && hasPicker;
  const readOnly = !supportsFileSystemAccess;

  return {
    isMobileBrowser,
    supportsFileSystemAccess,
    readOnly,
    platformInfo: (version) => ({
      version,
      os: "web",
      is_mobile: isMobileBrowser,
      supports_trash: false,
      supports_folder_move: supportsFileSystemAccess,
      supports_prune_empty: supportsFileSystemAccess,
      supports_open_folder: false,
      supports_native_picker: true,
      can_self_install: false,
      suggested_folders: [],
    }),
  };
}

function makeUniqueKey(base: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base} (${Date.now()})`;
}

/** True when both handles are the same folder or one contains the other. */
async function foldersOverlap(
  a: WebFileSystemDirectoryHandle,
  b: WebFileSystemDirectoryHandle
): Promise<boolean> {
  if (await a.isSameEntry(b)) return true;
  if (typeof a.resolve === "function" && (await a.resolve(b)) !== null) return true;
  return typeof b.resolve === "function" && (await b.resolve(a)) !== null;
}

/**
 * Registers a folder, or returns null when it was already added. Overlapping folders are refused:
 * the same file would be listed twice, and removing its "copy" would delete the only original.
 */
async function registerDirectoryHandle(
  handle: WebFileSystemDirectoryHandle
): Promise<string | null> {
  for (const [name, existing] of rootHandles) {
    if (await existing.isSameEntry(handle).catch(() => false)) return null;
    if (await foldersOverlap(existing, handle).catch(() => false)) {
      throw new Error(`"${handle.name}" overlaps "${name}", which is already added`);
    }
  }
  const key = makeUniqueKey(handle.name || "Folder", [
    ...rootHandles.keys(),
    ...readOnlyFiles.keys(),
  ]);
  rootHandles.set(key, handle);
  return key;
}

function pickReadOnlyFiles(
  isMobileBrowser: boolean,
  acceptImagesOnly: boolean
): Promise<{ key: string; files: File[] } | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (acceptImagesOnly) {
      input.accept = "image/*";
    }
    if (!isMobileBrowser) {
      input.setAttribute("webkitdirectory", "");
    }
    input.style.position = "fixed";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";
    document.body.appendChild(input);

    let settled = false;
    const finish = (value: { key: string; files: File[] } | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("focus", onFocus);
      input.remove();
      resolve(value);
    };

    const onFocus = () => {
      window.setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          finish(null);
        }
      }, 300);
    };

    input.addEventListener("change", () => {
      const files = input.files ? Array.from(input.files) : [];
      if (files.length === 0) {
        finish(null);
        return;
      }
      const firstRel =
        (files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || "";
      const base = firstRel.includes("/")
        ? firstRel.split("/")[0]
        : isMobileBrowser
          ? acceptImagesOnly
            ? "Selected photos"
            : "Selected files"
          : "Folder";
      const key = makeUniqueKey(base, [...rootHandles.keys(), ...readOnlyFiles.keys()]);
      readOnlyFiles.set(key, files);
      finish({ key, files });
    });

    window.addEventListener("focus", onFocus, { once: true });
    input.click();
  });
}

const STORE_NAME = "handles";
const QUARANTINE_KEY = "quarantine";

type StoredHandleRecord = {
  key: string;
  handle: WebFileSystemDirectoryHandle;
};

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(activeDbName, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

async function saveWebDestination(
  key: string,
  handle: WebFileSystemDirectoryHandle
): Promise<void> {
  try {
    const db = await openHandleDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const record: StoredHandleRecord = { key, handle };
        store.put(record, QUARANTINE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Failed to store handle"));
        tx.onabort = () => reject(tx.error ?? new Error("Handle store aborted"));
      });
    } finally {
      db.close();
    }
  } catch {
    // Gracefully ignore private-mode restrictions or non-cloneable test handles.
  }
}

export async function loadSavedWebDestination(): Promise<string | null> {
  try {
    const db = await openHandleDb();
    try {
      const record = await new Promise<StoredHandleRecord | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(QUARANTINE_KEY);
        req.onsuccess = () => resolve(req.result as StoredHandleRecord | undefined);
        req.onerror = () => reject(req.error ?? new Error("Failed to read stored handle"));
      });
      if (record && record.handle && record.handle.kind === "directory" && record.key) {
        destHandles.set(record.key, record.handle);
        return record.key;
      }
      return null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function clearSavedWebDestination(): Promise<void> {
  destHandles.clear();
  try {
    const db = await openHandleDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        store.delete(QUARANTINE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Failed to clear handle"));
        tx.onabort = () => reject(tx.error ?? new Error("Handle clear aborted"));
      });
    } finally {
      db.close();
    }
  } catch {
    // Ignore storage cleanup failures.
  }
}

async function ensureReadWritePermission(handle: WebFileSystemDirectoryHandle): Promise<boolean> {
  if (typeof handle.queryPermission !== "function") return true;
  try {
    const current = await handle.queryPermission({ mode: "readwrite" });
    if (current === "granted") return true;
    if (typeof handle.requestPermission !== "function") return false;
    return (await handle.requestPermission({ mode: "readwrite" })) === "granted";
  } catch {
    return false;
  }
}

async function callDirectoryPicker(
  id: string,
  startIn: "pictures" | "documents" | "downloads" | "music"
): Promise<WebFileSystemDirectoryHandle> {
  const picker = (window as unknown as { showDirectoryPicker: ShowDirectoryPickerFn })
    .showDirectoryPicker;
  try {
    return await picker({ id, mode: "readwrite", startIn });
  } catch (err) {
    if (err instanceof TypeError) {
      return await picker({ mode: "readwrite" });
    }
    throw err;
  }
}

export async function pickWebFolder(
  acceptImagesOnly = true,
  startIn: "pictures" | "documents" | "downloads" | "music" = acceptImagesOnly ? "pictures" : "downloads"
): Promise<string | null> {
  const caps = getWebCapabilities();
  if (caps.supportsFileSystemAccess) {
    try {
      const handle = await callDirectoryPicker(`${activePickerPrefix}-scan`, startIn);
      return await registerDirectoryHandle(handle);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return null;
      throw err;
    }
  }
  const picked = await pickReadOnlyFiles(caps.isMobileBrowser, acceptImagesOnly);
  return picked ? picked.key : null;
}

export async function pickWebDestinationFolder(
  startIn: "pictures" | "documents" | "downloads" | "music" = "pictures"
): Promise<string | null> {
  const caps = getWebCapabilities();
  if (!caps.supportsFileSystemAccess) return null;
  try {
    const handle = await callDirectoryPicker(`${activePickerPrefix}-quarantine`, startIn);
    for (const [key, existing] of destHandles.entries()) {
      try {
        if (await existing.isSameEntry(handle)) {
          await saveWebDestination(key, handle);
          return key;
        }
      } catch {
        // Ignore stale handle.
      }
    }
    const key = makeUniqueKey(handle.name || "Duplicates", destHandles.keys());
    destHandles.set(key, handle);
    await saveWebDestination(key, handle);
    return key;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return null;
    throw err;
  }
}

export async function addDroppedWebHandles(
  items: DataTransferItemList
): Promise<{ added: string[]; rejected: string[] }> {
  const added: string[] = [];
  const rejected: string[] = [];
  const caps = getWebCapabilities();
  if (!caps.supportsFileSystemAccess) return { added, rejected };
  // The item list is emptied once the drop event ends, so request every handle up front.
  const pending: Promise<WebFileSystemHandle | null>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as DataTransferItem & {
      getAsFileSystemHandle?: () => Promise<WebFileSystemHandle | null>;
    };
    if (item.kind === "file" && typeof item.getAsFileSystemHandle === "function") {
      pending.push(item.getAsFileSystemHandle().catch(() => null));
    }
  }
  for (const handle of await Promise.all(pending)) {
    if (!handle) continue;
    if (handle.kind !== "directory") {
      rejected.push(`"${handle.name}" is a file — drop folders only`);
      continue;
    }
    try {
      const key = await registerDirectoryHandle(handle as WebFileSystemDirectoryHandle);
      if (key) added.push(key);
    } catch (err) {
      rejected.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { added, rejected };
}

export function removeWebRoot(key: string): void {
  rootHandles.delete(key);
  readOnlyFiles.delete(key);
}

function acceptsFile(
  name: string,
  allowed: Set<string>,
  excluded: Set<string>,
  allowAll: boolean
): boolean {
  const ext = getFileExtension(name);
  if (allowAll) {
    if (excluded.size === 0 || ext.length === 0) return true;
    return !excluded.has(ext);
  }
  return ext.length > 0 && allowed.has(ext);
}

function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

/** Already-deleted files must never be offered as the copy to keep. */
function isSystemTrashName(name: string): boolean {
  return /^(\$recycle\.bin|recycler|system volume information|\.trash|\.trashes|\.trash-.*|\.trashed-.*)$/i.test(
    name
  );
}

function shouldSkipName(name: string, includeHidden: boolean): boolean {
  return isSystemTrashName(name) || (!includeHidden && isHiddenName(name));
}

function bytesToHex(buf: ArrayBuffer | Uint8Array): string {
  const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const copy =
    data instanceof Uint8Array
      ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
      : data;
  const digest = await crypto.subtle.digest("SHA-256", copy as ArrayBuffer);
  return bytesToHex(digest);
}

async function computeQuickSampleHash(file: File): Promise<string> {
  const size = file.size;
  const head = new Uint8Array(await file.slice(0, QUICK_SAMPLE_BYTES).arrayBuffer());
  const tail = new Uint8Array(await file.slice(Math.max(0, size - QUICK_SAMPLE_BYTES)).arrayBuffer());
  const combined = new Uint8Array(8 + head.byteLength + tail.byteLength);
  const view = new DataView(combined.buffer);
  view.setUint32(0, size >>> 0, true);
  view.setUint32(4, Math.floor(size / 0x100000000), true);
  combined.set(head, 8);
  combined.set(tail, 8 + head.byteLength);
  return await sha256Hex(combined);
}

/**
 * `storedColors` returns the pixel values as saved, like the native app compares them, instead of
 * converting them for the screen with the embedded colour profile.
 */
async function decodeBitmap(file: File, storedColors = false): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, {
      imageOrientation: "from-image",
      colorSpaceConversion: storedColors ? "none" : "default",
    });
  } catch {
    return await createImageBitmap(file);
  }
}

async function renderToDataUrl(
  file: File,
  width: number,
  height: number,
  squareCover: boolean
): Promise<string> {
  const bitmap = await decodeBitmap(file);
  try {
    let targetW = width;
    let targetH = height;
    let sx = 0;
    let sy = 0;
    let sw = bitmap.width;
    let sh = bitmap.height;

    if (squareCover) {
      const side = Math.min(bitmap.width, bitmap.height);
      sx = Math.floor((bitmap.width - side) / 2);
      sy = Math.floor((bitmap.height - side) / 2);
      sw = side;
      sh = side;
    } else {
      const scale = Math.min(1, width / bitmap.width, height / bitmap.height);
      targetW = Math.max(1, Math.round(bitmap.width * scale));
      targetH = Math.max(1, Math.round(bitmap.height * scale));
    }

    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(targetW, targetH);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable");
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, targetW, targetH);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      return await blobToDataUrl(blob);
    }

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, targetW, targetH);
    return canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read preview"));
    reader.readAsDataURL(blob);
  });
}

const MAX_WEB_DECODED_BYTES = 256 * 1024 * 1024;

type DrawableFrame = ImageBitmap | CanvasImageSource;

/** SHA-256 of dimensions plus RGBA pixels, ignoring colour hidden under full transparency. */
async function hashFramePixels(source: DrawableFrame, w: number, h: number): Promise<string> {
  if (w === 0 || h === 0) throw new Error("Image has zero dimension");
  if (w * h * 4 > MAX_WEB_DECODED_BYTES) {
    throw new Error("Decoded image exceeds browser memory limit");
  }
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (typeof OffscreenCanvas !== "undefined") {
    ctx = new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });
  } else {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(source, 0, 0);
  const rgba = ctx.getImageData(0, 0, w, h).data;

  const payload = new Uint8Array(8 + rgba.byteLength);
  const view = new DataView(payload.buffer);
  view.setUint32(0, w, true);
  view.setUint32(4, h, true);
  payload.set(rgba, 8);
  for (let i = 8; i < payload.length; i += 4) {
    if (payload[i + 3] === 0) payload.fill(0, i, i + 3);
  }
  return sha256Hex(payload);
}

type WebImageDecoder = {
  tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } | null };
  completed: Promise<void>;
  decode(options: { frameIndex: number }): Promise<{
    image: CanvasImageSource & {
      displayWidth: number;
      displayHeight: number;
      /** Microseconds. */
      duration: number | null;
      close(): void;
    };
  }>;
  close(): void;
};
type WebImageDecoderCtor = {
  new (init: {
    data: ArrayBuffer;
    type: string;
    colorSpaceConversion: "none";
  }): WebImageDecoder;
  isTypeSupported(type: string): Promise<boolean>;
};

async function fingerprintAllFrames(
  data: ArrayBuffer,
  compare: ReadonlySet<string>
): Promise<{ hashHex: string; width: number; height: number; frames: number }> {
  const Decoder = (globalThis as unknown as { ImageDecoder?: WebImageDecoderCtor }).ImageDecoder;
  const type = sniffImageType(new Uint8Array(data));
  if (!Decoder || !type || !(await Decoder.isTypeSupported(type))) {
    throw new Error(
      "This browser cannot compare every frame or page of this image — use Fast mode or the native app"
    );
  }
  const decoder = new Decoder({ data, type, colorSpaceConversion: "none" });
  try {
    await decoder.tracks.ready;
    await decoder.completed;
    const frames = decoder.tracks.selectedTrack?.frameCount ?? 0;
    if (frames < 1) throw new Error("Image contains no frames");
    let width = 0;
    let height = 0;
    let digests = "";
    let delays = "";
    for (let frameIndex = 0; frameIndex < frames; frameIndex++) {
      const { image } = await decoder.decode({ frameIndex });
      try {
        if (frameIndex === 0) {
          width = image.displayWidth;
          height = image.displayHeight;
        }
        digests += await hashFramePixels(image, image.displayWidth, image.displayHeight);
        delays += `${image.duration ?? 0},`;
      } finally {
        image.close();
      }
    }
    // A single frame must keep matching the same picture stored as a still image.
    const timing = compare.has("animation_timing") ? `:${delays}` : "";
    const hashHex =
      frames === 1
        ? digests
        : await sha256Hex(new TextEncoder().encode(`frames:${digests}${timing}`));
    return { hashHex, width, height, frames };
  } finally {
    decoder.close();
  }
}

/** Hash of the listed items regardless of order, or of the whole file when they are unknown. */
async function hashInfo(items: InfoItem[] | null, bytes: Uint8Array): Promise<string> {
  if (!items) return `file:${await sha256Hex(bytes)}`;
  const lines = await Promise.all(items.map(async ([k, data]) => `${k}:${await sha256Hex(data)}`));
  return [...new Set(lines)].sort().join(";");
}

async function readImageDetails(file: File): Promise<string[]> {
  return readPhotoDetails(new Uint8Array(await file.arrayBuffer()));
}

async function computeImageFingerprint(
  file: File,
  compare: ReadonlySet<string>
): Promise<{ hashHex: string; width: number; height: number; frames: number }> {
  const data = await file.arrayBuffer();
  const bytes = new Uint8Array(data);
  let extras = "";
  if (compare.has("color_profile")) {
    extras += `|color_profile=${await hashInfo(await readColorProfile(bytes), bytes)}`;
  }
  if (compare.has("photo_info")) {
    extras += `|photo_info=${await hashInfo(readPhotoInfo(bytes), bytes)}`;
  }
  if (compare.has("file_format")) extras += `|file_format=${imageFormatName(bytes)}`;
  const pixels = await computePixelFingerprint(file, data, compare);
  if (!extras) return pixels;
  const hashHex = await sha256Hex(new TextEncoder().encode(pixels.hashHex + extras));
  return { ...pixels, hashHex };
}

async function computePixelFingerprint(
  file: File,
  data: ArrayBuffer,
  compare: ReadonlySet<string>
): Promise<{ hashHex: string; width: number; height: number; frames: number }> {
  const bytes = new Uint8Array(data);
  if (hasMultipleFrames(bytes)) return fingerprintAllFrames(data, compare);

  let bitmap: ImageBitmap;
  try {
    bitmap = await decodeBitmap(file, true);
  } catch (err) {
    const ext = getFileExtension(file.name);
    if (ext === "heic" || ext === "heif" || ext === "hif") {
      throw new Error(
        "HEIC/HEIF pixel decoding is not supported by this browser — use Fast mode or the native app"
      );
    }
    throw err;
  }
  try {
    const { width, height } = bitmap;
    const hashHex = isDeepColorPng(bytes)
      ? await sha256Hex(new TextEncoder().encode(`png16:${await sha256Hex(data)}`))
      : await hashFramePixels(bitmap, width, height);
    return { hashHex, width, height, frames: 1 };
  } finally {
    bitmap.close();
  }
}

async function readBitmapDimensions(file: File): Promise<{ width: number; height: number }> {
  try {
    const bitmap = await decodeBitmap(file);
    const dims = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dims;
  } catch {
    return { width: 0, height: 0 };
  }
}

type DiscoveredWebItem = {
  path: string;
  name: string;
  rank: number;
  protected: boolean;
  rootKey: string;
  file: File;
  fileHandle?: WebFileSystemFileHandle;
  parentHandle?: WebFileSystemDirectoryHandle;
  dirChain: WebFileSystemDirectoryHandle[];
};

function bucketValid<T extends { protected: boolean }>(bucket: T[], compareMode: boolean): boolean {
  return (
    bucket.length >= 2 &&
    (!compareMode || (bucket.some((x) => x.protected) && bucket.some((x) => !x.protected)))
  );
}

function entriesFormGroup(group: WebFileEntry[], compareMode: boolean): boolean {
  return bucketValid(
    group.map((e) => e.photo),
    compareMode
  );
}

async function isSameFile(a: WebFileEntry, b: WebFileEntry): Promise<boolean> {
  if (!a.fileHandle || !b.fileHandle) return false;
  return a.fileHandle.isSameEntry(b.fileHandle).catch(() => false);
}

/** Second line of defence behind the overlapping-folder check; protected entries win. */
async function dropSamePhysicalFile(list: WebFileEntry[]): Promise<WebFileEntry[]> {
  if (list.length < 2 || new Set(list.map((e) => e.rootKey)).size < 2) return list;
  const kept: WebFileEntry[] = [];
  const protectedFirst = [...list].sort(
    (a, b) => Number(b.photo.protected) - Number(a.photo.protected)
  );
  for (const entry of protectedFirst) {
    let seen = false;
    for (const other of kept) {
      // Two paths can only be the same file when the names match.
      if (other.fileName === entry.fileName && (await isSameFile(other, entry))) {
        seen = true;
        break;
      }
    }
    if (!seen) kept.push(entry);
  }
  return kept;
}

export async function scanWebFolders(
  roots: RootFolder[],
  options: {
    include_subfolders: boolean;
    extensions: string[];
    excluded_extensions?: string[];
    mode: ScanMode;
    include_hidden: boolean;
    min_size?: number;
    compare?: string[];
    exact_file_only?: boolean;
    supports_visual_thumbnails?: boolean;
    finding_label?: string;
    analyzing_label?: string;
    standard_fingerprint?: WebStandardFingerprintFn;
    read_details?: (file: File) => Promise<string[] | undefined>;
  },
  onProgress: (p: ProgressSnapshot) => void,
  isCancelled: () => boolean
): Promise<ScanReport> {
  if (roots.length === 0) throw new Error("Add at least one folder to scan");
  if (!roots.some((r) => !r.protected)) throw new Error("Add at least one target folder");

  const compareMode = roots.some((r) => r.protected);
  const exactFile = Boolean(options.exact_file_only || options.mode === "fast");
  const compare: ReadonlySet<string> = new Set(options.compare ?? []);
  const allowAll = Boolean(options.exact_file_only && options.extensions.length === 0);
  const minSize = options.min_size ?? 0;
  const allowed = new Set(options.extensions.map((e) => e.toLowerCase()));
  const excluded = new Set((options.excluded_extensions ?? []).map((e) => e.toLowerCase()));
  const supportsThumbs = options.supports_visual_thumbnails ?? true;
  const findingLabel = options.finding_label ?? (supportsThumbs ? "Finding images" : "Finding files");
  const errors: string[] = [];
  const discovered: DiscoveredWebItem[] = [];

  onProgress({ phase: findingLabel, done: 0, total: 0 });

  for (let rank = 0; rank < roots.length; rank++) {
    const root = roots[rank];
    const dirHandle = rootHandles.get(root.path);
    if (dirHandle) {
      const walk = async (
        dir: WebFileSystemDirectoryHandle,
        relPrefix: string,
        chain: WebFileSystemDirectoryHandle[]
      ) => {
        for await (const entry of dir.values()) {
          if (isCancelled()) throw new Error("Scan cancelled");
          if (shouldSkipName(entry.name, options.include_hidden)) continue;
          const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.kind === "directory") {
            if (options.include_subfolders) {
              await walk(entry as WebFileSystemDirectoryHandle, relPath, [
                ...chain,
                entry as WebFileSystemDirectoryHandle,
              ]);
            }
            continue;
          }
          if (!acceptsFile(entry.name, allowed, excluded, allowAll)) continue;
          try {
            const fh = entry as WebFileSystemFileHandle;
            const file = await fh.getFile();
            if (exactFile && file.size === 0) continue;
            if (minSize > 0 && file.size < minSize) continue;
            discovered.push({
              path: relPath,
              name: entry.name,
              rank,
              protected: root.protected,
              rootKey: root.path,
              file,
              fileHandle: fh,
              parentHandle: dir,
              dirChain: chain,
            });
            onProgress({ phase: findingLabel, done: discovered.length, total: 0 });
          } catch (err) {
            errors.push(`${relPath} — ${String(err)}`);
          }
        }
      };
      await walk(dirHandle, root.path, [dirHandle]);
    } else {
      const roList = readOnlyFiles.get(root.path) ?? [];
      for (const file of roList) {
        if (isCancelled()) throw new Error("Scan cancelled");
        const rel =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
          `${root.path}/${file.name}`;
        const segments = rel.split("/").filter(Boolean);
        if (segments.slice(1).some((part) => shouldSkipName(part, options.include_hidden))) continue;
        if (!options.include_subfolders && segments.length > 2) continue;
        if (!acceptsFile(file.name, allowed, excluded, allowAll)) continue;
        if (exactFile && file.size === 0) continue;
        if (minSize > 0 && file.size < minSize) continue;
        discovered.push({
          path: rel,
          name: file.name,
          rank,
          protected: root.protected,
          rootKey: root.path,
          file,
          dirChain: [],
        });
        onProgress({ phase: findingLabel, done: discovered.length, total: 0 });
      }
    }
  }

  let workItems = discovered;
  if (exactFile) {
    const bySize = new Map<number, DiscoveredWebItem[]>();
    for (const item of discovered) {
      const list = bySize.get(item.file.size) ?? [];
      list.push(item);
      bySize.set(item.file.size, list);
    }
    const sizeSurvivors: DiscoveredWebItem[] = [];
    for (const bucket of bySize.values()) {
      if (bucketValid(bucket, compareMode)) sizeSurvivors.push(...bucket);
    }

    const smallItems = sizeSurvivors.filter((it) => it.file.size <= QUICK_SAMPLE_BYTES * 2);
    const largeItems = sizeSurvivors.filter((it) => it.file.size > QUICK_SAMPLE_BYTES * 2);
    workItems = [...smallItems];

    if (largeItems.length > 0) {
      onProgress({ phase: "Sampling candidates", done: 0, total: largeItems.length });
      const byQuick = new Map<string, DiscoveredWebItem[]>();
      for (let i = 0; i < largeItems.length; i++) {
        if (isCancelled()) throw new Error("Scan cancelled");
        const item = largeItems[i];
        try {
          const qHash = await computeQuickSampleHash(item.file);
          const list = byQuick.get(qHash) ?? [];
          list.push(item);
          byQuick.set(qHash, list);
        } catch (err) {
          errors.push(`${item.path} — ${err instanceof Error ? err.message : String(err)}`);
        }
        onProgress({ phase: "Sampling candidates", done: i + 1, total: largeItems.length });
      }
      for (const bucket of byQuick.values()) {
        if (bucketValid(bucket, compareMode)) workItems.push(...bucket);
      }
    }
  }

  const phase = exactFile
    ? "Hashing files"
    : options.analyzing_label ?? (supportsThumbs ? "Reading pixels" : "Analyzing files");
  onProgress({ phase, done: 0, total: workItems.length });

  const buckets = new Map<string, WebFileEntry[]>();
  const entriesById = new Map<number, WebFileEntry>();

  for (let i = 0; i < workItems.length; i++) {
    if (isCancelled()) throw new Error("Scan cancelled");
    const item = workItems[i];
    try {
      let hashHex: string;
      let width = 0;
      let height = 0;
      let frames = 1;
      if (exactFile) {
        const bytes = await item.file.arrayBuffer();
        hashHex = await sha256Hex(bytes);
      } else {
        const fp = await (options.standard_fingerprint ?? computeImageFingerprint)(
          item.file,
          compare
        );
        hashHex = fp.hashHex;
        width = fp.width ?? 0;
        height = fp.height ?? 0;
        frames = fp.frames ?? 1;
      }
      const id = nextId++;
      const entry: WebFileEntry = {
        id,
        photo: {
          id,
          path: item.path,
          name: item.name,
          rank: item.rank,
          protected: item.protected,
          size: item.file.size,
          modified: item.file.lastModified,
          created: item.file.lastModified,
          width,
          height,
          frames,
        },
        rank: item.rank,
        rootKey: item.rootKey,
        file: item.file,
        fileHandle: item.fileHandle,
        parentHandle: item.parentHandle,
        dirChain: item.dirChain,
        fileName: item.name,
        hashHex,
        exactFile,
      };
      entriesById.set(id, entry);
      const list = buckets.get(hashHex) ?? [];
      list.push(entry);
      buckets.set(hashHex, list);
    } catch (err) {
      errors.push(`${item.path} — ${err instanceof Error ? err.message : String(err)}`);
    }
    onProgress({ phase, done: i + 1, total: workItems.length });
  }

  const candidateGroups: WebFileEntry[][] = [];
  for (const list of buckets.values()) {
    const distinct = await dropSamePhysicalFile(list);
    if (entriesFormGroup(distinct, compareMode)) candidateGroups.push(distinct);
  }

  const verifiedGroups: WebFileEntry[][] = [];
  onProgress({ phase: "Verifying matches", done: 0, total: candidateGroups.length });

  for (let i = 0; i < candidateGroups.length; i++) {
    if (isCancelled()) throw new Error("Scan cancelled");
    const group = candidateGroups[i];
    if (exactFile && supportsThumbs) {
      for (const entry of group) {
        const dims = await readBitmapDimensions(entry.file);
        entry.photo.width = dims.width;
        entry.photo.height = dims.height;
      }
    } else if (!exactFile) {
      const readDetails =
        options.read_details ?? (options.standard_fingerprint ? undefined : readImageDetails);
      for (const entry of group) {
        entry.photo.details = await readDetails?.(entry.file).catch(() => undefined);
      }
    }
    verifiedGroups.push(group);
    onProgress({ phase: "Verifying matches", done: i + 1, total: candidateGroups.length });
  }

  const usedRoots = new Map<string, WebFileSystemDirectoryHandle>();
  for (const r of roots) {
    const h = rootHandles.get(r.path);
    if (h) usedRoots.set(r.path, h);
  }

  currentSession = {
    exactFile,
    compare,
    standardFingerprint: options.standard_fingerprint,
    entriesById,
    groups: verifiedGroups,
    rootHandles: usedRoots,
  };

  return {
    count: discovered.length,
    errors,
    groups: verifiedGroups.map((g) => g.map((e) => e.photo)),
  };
}

export async function getWebThumbnail(id: number): Promise<string> {
  const entry = currentSession?.entriesById.get(id);
  if (!entry) throw new Error("Unknown image");
  return renderToDataUrl(entry.file, 160, 160, true);
}

export async function getWebPreview(id: number): Promise<string> {
  const entry = currentSession?.entriesById.get(id);
  if (!entry) throw new Error("Unknown image");
  return renderToDataUrl(entry.file, 1024, 1024, false);
}

export function getWebAudioObjectUrl(id: number): string | null {
  const entry = currentSession?.entriesById.get(id);
  if (!entry) return null;
  try {
    return URL.createObjectURL(entry.file);
  } catch {
    return null;
  }
}

function splitName(fileName: string): [string, string] {
  const dot = fileName.lastIndexOf(".");
  if (dot > 0 && dot < fileName.length - 1) {
    return [fileName.slice(0, dot), fileName.slice(dot)];
  }
  return [fileName, ""];
}

async function fileExistsInDir(dir: WebFileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

async function findAvailableName(
  dir: WebFileSystemDirectoryHandle,
  desired: string
): Promise<string> {
  if (!(await fileExistsInDir(dir, desired))) return desired;
  const [stem, ext] = splitName(desired);
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!(await fileExistsInDir(dir, candidate))) return candidate;
  }
  throw new Error("Too many filename collisions in destination folder");
}

async function verifyEntryMatches(
  keep: WebFileEntry,
  victim: WebFileEntry,
  { exactFile, compare, standardFingerprint }: WebSession
): Promise<void> {
  if (!victim.fileHandle || !victim.parentHandle) {
    throw new Error("Read-only mode cannot modify files");
  }
  if (await isSameFile(keep, victim)) {
    throw new Error("Both entries are the same file");
  }
  const keepFresh = keep.fileHandle ? await keep.fileHandle.getFile() : keep.file;
  const victimFresh = await victim.fileHandle.getFile();
  if (exactFile) {
    if (keepFresh.size !== victimFresh.size) throw new Error("File sizes differ");
    const [a, b] = await Promise.all([keepFresh.arrayBuffer(), victimFresh.arrayBuffer()]);
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    if (va.length !== vb.length) throw new Error("File lengths differ");
    for (let i = 0; i < va.length; i++) {
      if (va[i] !== vb[i]) throw new Error("File changed since scan");
    }
    const [ha, hb] = await Promise.all([sha256Hex(va), sha256Hex(vb)]);
    if (ha !== keep.hashHex || hb !== victim.hashHex) throw new Error("File hash changed since scan");
    return;
  }
  const fingerprintFn = standardFingerprint ?? computeImageFingerprint;
  const [fk, fv] = await Promise.all([
    fingerprintFn(keepFresh, compare),
    fingerprintFn(victimFresh, compare),
  ]);
  if (fk.hashHex !== keep.hashHex || fv.hashHex !== victim.hashHex) {
    throw new Error("Document or image content changed since scan");
  }
}

async function isDirEmpty(dir: WebFileSystemDirectoryHandle): Promise<boolean> {
  for await (const _ of dir.values()) {
    return false;
  }
  return true;
}

async function pruneEmptyChain(chain: WebFileSystemDirectoryHandle[]): Promise<void> {
  for (let i = chain.length - 1; i >= 1; i--) {
    const child = chain[i];
    const parent = chain[i - 1];
    try {
      if (await isDirEmpty(child)) {
        await parent.removeEntry(child.name);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

export async function runWebCleanup(
  ids: number[],
  action: { kind: "permanent" } | { kind: "folder"; path: string },
  pruneEmpty: boolean,
  onProgress: (p: ProgressSnapshot) => void,
  isCancelled: () => boolean
): Promise<ScanReport> {
  const session = currentSession;
  if (!session) throw new Error("Scan folders first");
  const selected = new Set(ids);

  let destHandle: WebFileSystemDirectoryHandle | null = null;
  if (action.kind === "folder") {
    destHandle = destHandles.get(action.path) ?? null;
    if (!destHandle) {
      const restoredKey = await loadSavedWebDestination();
      if (restoredKey) {
        destHandle = destHandles.get(action.path) ?? destHandles.get(restoredKey) ?? null;
      }
    }
    if (!destHandle) throw new Error("Choose a destination folder first");
    if (!(await ensureReadWritePermission(destHandle))) {
      throw new Error("Write permission denied for destination folder");
    }
    for (const rootHandle of session.rootHandles.values()) {
      try {
        const same = await rootHandle.isSameEntry(destHandle);
        const inside =
          typeof rootHandle.resolve === "function"
            ? (await rootHandle.resolve(destHandle)) !== null
            : false;
        if (same || inside) {
          throw new Error("Choose a folder outside your scan folders");
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("outside your scan folders")) throw err;
      }
    }
  }

  const plan: { victim: WebFileEntry; keep: WebFileEntry }[] = [];
  for (const group of session.groups) {
    const victims = group.filter((e) => selected.has(e.id));
    if (victims.length === 0) continue;
    if (victims.some((v) => v.photo.protected)) {
      throw new Error("Protected reference files cannot be removed");
    }
    const keep =
      group.find((e) => e.photo.protected) ?? group.find((e) => !selected.has(e.id));
    if (!keep) throw new Error("Keep at least one copy in every group");
    for (const victim of victims) {
      plan.push({ victim, keep });
    }
  }

  const errors: string[] = [];
  const removed: number[] = [];
  onProgress({ phase: "Removing duplicates", done: 0, total: plan.length });

  for (let i = 0; i < plan.length; i++) {
    if (isCancelled()) {
      errors.push("Stopped by user");
      break;
    }
    const { victim, keep } = plan[i];
    try {
      await verifyEntryMatches(keep, victim, session);
      if (action.kind === "folder" && destHandle) {
        const freshFile = await victim.fileHandle!.getFile();
        const bytes = await freshFile.arrayBuffer();
        const targetName = await findAvailableName(destHandle, victim.fileName);
        const created = await destHandle.getFileHandle(targetName, { create: true });
        const writable = await created.createWritable();
        try {
          await writable.write(bytes);
          await writable.close();
        } catch (err) {
          await writable.abort?.().catch(() => {});
          await destHandle.removeEntry(targetName).catch(() => {});
          throw err;
        }
        const verifiedCopy = await created.getFile();
        if (verifiedCopy.size !== bytes.byteLength) {
          await destHandle.removeEntry(targetName).catch(() => {});
          throw new Error("Incomplete copy to destination");
        }
        await victim.parentHandle!.removeEntry(victim.fileName);
      } else {
        await victim.parentHandle!.removeEntry(victim.fileName);
      }

      if (pruneEmpty && victim.dirChain.length > 1) {
        await pruneEmptyChain(victim.dirChain);
      }
      removed.push(victim.id);
    } catch (err) {
      errors.push(`${victim.photo.path} — ${err instanceof Error ? err.message : String(err)}`);
    }
    onProgress({ phase: "Removing duplicates", done: i + 1, total: plan.length });
  }

  const gone = new Set(removed);
  const compareMode = session.groups.some((g) => g.some((e) => e.photo.protected));
  session.groups = session.groups
    .map((g) => g.filter((e) => !gone.has(e.id)))
    .filter((g) => entriesFormGroup(g, compareMode));
  return { count: removed.length, removed, errors, groups: [] };
}
