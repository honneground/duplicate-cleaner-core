import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { FormatGroup } from "../appConfig.ts";
import {
  ArchiveFileIcon,
  AudioFileIcon,
  CheckIcon,
  CloseIcon,
  ExternalLinkIcon,
  FileIcon,
  FolderOpenIcon,
  ImageFileIcon,
  LogIcon,
  SearchIcon,
  TrashIcon,
  TuneIcon,
  UndoIcon,
  VideoFileIcon,
} from "./Icons.tsx";
import { KeepRuleModal } from "./KeepRuleModal.tsx";
import { M3Select } from "./M3Select.tsx";
import { Modal } from "./Modal.tsx";
import { formatKeepRuleSummary, toggle, type KeepRuleConfig, type Photo } from "../rules.ts";
import {
  formatBytes,
  formatDate,
  formatDuration,
  formatPath,
  formatWrappablePath,
  getFileExtension,
  splitPathDisplay,
  type AudioMetadata,
} from "../types.ts";
import { getWebThumbnail } from "../webEngine.ts";

const thumbCache = new Map<number, string>();

type FileCategoryInfo = {
  categoryId: string;
  categoryLabel: string;
  extLabel: string;
};

function resolveFileCategory(name: string, formatGroups: FormatGroup[]): FileCategoryInfo {
  const ext = getFileExtension(name);
  const extLabel = ext ? ext.slice(0, 6).toUpperCase() : "FILE";
  if (ext) {
    for (const group of formatGroups) {
      if (group.extensions.some((e) => e.toLowerCase() === ext)) {
        const id = group.id.toLowerCase();
        const categoryId =
          id.startsWith("image")
            ? "image"
            : id.startsWith("video")
              ? "video"
              : id.startsWith("audio") ||
                  id === "flac" ||
                  id === "wav" ||
                  id === "m4a" ||
                  id === "aac" ||
                  id === "aiff" ||
                  id === "mp3" ||
                  id === "ogg" ||
                  id === "alac"
                ? "audio"
                : id.startsWith("doc") ||
                    id === "pdf" ||
                    id === "office" ||
                    id === "odf" ||
                    id === "epub" ||
                    id === "text" ||
                    id === "markup"
                  ? "document"
                  : id.startsWith("arch")
                    ? "archive"
                    : "other";
        return { categoryId, categoryLabel: group.label, extLabel };
      }
    }
  }
  return { categoryId: "other", categoryLabel: "Other file", extLabel };
}

function CategoryGlyph({ categoryId, className }: { categoryId: string; className: string }) {
  switch (categoryId) {
    case "image":
      return <ImageFileIcon className={className} />;
    case "video":
      return <VideoFileIcon className={className} />;
    case "audio":
      return <AudioFileIcon className={className} />;
    case "document":
      return <LogIcon className={className} />;
    case "archive":
      return <ArchiveFileIcon className={className} />;
    default:
      return <FileIcon className={className} />;
  }
}

function GroupThumb({
  photoId,
  alt,
  isWeb,
  onClick,
}: {
  photoId: number;
  alt: string;
  isWeb: boolean;
  onClick: () => void;
}) {
  const [src, setSrc] = useState<string>(() => thumbCache.get(photoId) ?? "");
  const [visible, setVisible] = useState(() => thumbCache.has(photoId));
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (visible) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const cached = thumbCache.get(photoId);
    if (cached) {
      setSrc(cached);
      return;
    }
    if (!isWeb && (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window))) return;
    let alive = true;
    const loader = isWeb
      ? getWebThumbnail(photoId)
      : invoke<string>("get_thumbnail", { id: photoId });
    loader
      .then((url) => {
        if (url) thumbCache.set(photoId, url);
        if (alive && url) setSrc(url);
      })
      .catch(() => {
        if (alive) setSrc("error");
      });
    return () => {
      alive = false;
    };
  }, [visible, photoId, isWeb]);

  return (
    <button
      ref={ref}
      type="button"
      className="group-thumb"
      aria-label={`Preview ${alt}`}
      onClick={onClick}
    >
      {src && src !== "error" ? (
        <img src={src} alt={alt} />
      ) : (
        <span className="group-thumb-fallback" aria-hidden="true" />
      )}
    </button>
  );
}

function AudioGroupThumb({
  photoId,
  alt,
  isWeb,
  category,
  onClick,
}: {
  photoId: number;
  alt: string;
  isWeb: boolean;
  category: FileCategoryInfo;
  onClick: () => void;
}) {
  const [src, setSrc] = useState<string>(() => thumbCache.get(photoId) || "");
  const [visible, setVisible] = useState(false);
  const ref = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || isWeb) return;
    const cached = thumbCache.get(photoId);
    if (cached) {
      setSrc(cached);
      return;
    }
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let alive = true;
    invoke<string>("get_thumbnail", { id: photoId })
      .then((url) => {
        if (url) thumbCache.set(photoId, url);
        if (alive && url) setSrc(url);
      })
      .catch(() => {
        if (alive) setSrc("error");
      });
    return () => {
      alive = false;
    };
  }, [visible, photoId, isWeb]);

  const hasCover = Boolean(src && src !== "error");
  return (
    <button
      ref={ref}
      type="button"
      className={`group-thumb ${hasCover ? "" : `file-badge-thumb file-cat-${category.categoryId}`}`}
      aria-label={`Inspect ${alt}`}
      onClick={onClick}
    >
      {hasCover ? (
        <img src={src} alt={alt} />
      ) : (
        <>
          <CategoryGlyph categoryId={category.categoryId} className="file-badge-glyph" />
          <span className="file-badge-ext">{category.extLabel}</span>
        </>
      )}
    </button>
  );
}

type ResultsViewProps = {
  groups: Photo[][];
  compare: boolean;
  isWeb?: boolean;
  readOnly?: boolean;
  supportsVisualThumbnails: boolean;
  supportsAudioPreview?: boolean;
  audioMeta?: AudioMetadata | null;
  audioSrc?: string | null;
  formatGroups: FormatGroup[];
  supportsOpenFolder: boolean;
  search: string;
  sort: number;
  rule: KeepRuleConfig;
  checked: Set<number>;
  historyLength: number;
  activePhoto: Photo | undefined;
  preview: string;
  onSearchChange: (value: string) => void;
  onSortChange: (value: number) => void;
  onRuleChange: (value: KeepRuleConfig) => void;
  onUndo: () => void;
  onSelectionChange: (ids: Set<number>, nextRule?: KeepRuleConfig) => void;
  onSelectPhoto: (photo: Photo) => void;
  onOpenFolder: (path: string) => void;
  onReviewChanges: () => void;
  onGetApp?: () => void;
};

export function ResultsView({
  groups,
  compare,
  isWeb = false,
  readOnly = false,
  supportsVisualThumbnails,
  supportsAudioPreview = false,
  audioMeta = null,
  audioSrc = null,
  formatGroups,
  supportsOpenFolder,
  search,
  sort,
  rule,
  checked,
  historyLength,
  activePhoto,
  preview,
  onSearchChange,
  onSortChange,
  onRuleChange,
  onUndo,
  onSelectionChange,
  onSelectPhoto,
  onOpenFolder,
  onReviewChanges,
  onGetApp,
}: ResultsViewProps) {
  const [isCompact, setIsCompact] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 760px)").matches : false
  );
  const [sheetOpen, setSheetOpen] = useState(false);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 760px)");
    const listener = (e: MediaQueryListEvent) => {
      setIsCompact(e.matches);
      if (!e.matches) setSheetOpen(false);
    };
    setIsCompact(mq.matches);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

  const groupBytes = (g: Photo[]) => g.reduce((sum, p) => sum + (checked.has(p.id) ? p.size : 0), 0);
  const sortKey = (g: Photo[]) => {
    if (sort === 0) return g.length;
    if (sort === 1) return g.reduce((max, p) => Math.max(max, p.size), 0);
    return groupBytes(g);
  };

  const ordered = [...groups].sort((a, b) => sortKey(b) - sortKey(a));
  const query = search.trim().toLowerCase();
  const filtered = query
    ? ordered.filter((g) => g.some((p) => formatPath(p.path).toLowerCase().includes(query)))
    : ordered;

  const totalBytes = ordered.flat().reduce((sum, p) => sum + (checked.has(p.id) ? p.size : 0), 0);

  const renderInspectorDetails = () => {
    if (!activePhoto) return null;
    const cat = resolveFileCategory(activePhoto.name, formatGroups);
    const hasAudioCover = Boolean(supportsAudioPreview && audioMeta?.cover_data_url);
    const audioSubtitle = supportsAudioPreview
      ? [audioMeta?.artist, audioMeta?.album].filter(Boolean).join(" · ")
      : "";
    const channelLabel = (ch?: number) =>
      ch === 1 ? "Mono" : ch === 2 ? "Stereo" : ch && ch > 2 ? `${ch}ch` : "";
    const inspectorStats = supportsAudioPreview
      ? [
          cat.extLabel,
          audioMeta && audioMeta.duration_ms > 0 ? formatDuration(audioMeta.duration_ms) : "",
          audioMeta && audioMeta.sample_rate > 0
            ? `${(audioMeta.sample_rate / 1000).toFixed(audioMeta.sample_rate % 1000 === 0 ? 0 : 1)} kHz`
            : "",
          audioMeta?.bit_depth ? `${audioMeta.bit_depth}-bit` : "",
          audioMeta?.bitrate_kbps ? `${audioMeta.bitrate_kbps} kbps` : "",
          channelLabel(audioMeta?.channels),
          formatBytes(activePhoto.size),
        ]
          .filter(Boolean)
          .join(" · ")
      : supportsVisualThumbnails && activePhoto.width > 0 && activePhoto.height > 0
        ? `${activePhoto.width} × ${activePhoto.height} · ${formatBytes(activePhoto.size)}`
        : `${cat.extLabel} · ${formatBytes(activePhoto.size)}`;
    return (
      <>
        {supportsVisualThumbnails ? (
          <div className={`preview-stage ${preview && preview !== "error" ? "" : "is-placeholder"}`}>
            {preview && preview !== "error" ? (
              <img src={preview} alt={activePhoto.name} />
            ) : (
              <span className="muted-sm">
                {preview === "error" ? "No preview" : "Loading…"}
              </span>
            )}
          </div>
        ) : hasAudioCover ? (
          <div className="audio-cover-stage">
            <img src={audioMeta!.cover_data_url!} alt={audioMeta?.title || activePhoto.name} />
          </div>
        ) : (
          <div className={`file-badge-stage file-cat-${cat.categoryId}`}>
            <CategoryGlyph categoryId={cat.categoryId} className="file-badge-stage-icon" />
            <span className="file-badge-stage-ext">{cat.extLabel}</span>
            <span className="file-badge-stage-cat">{cat.categoryLabel}</span>
          </div>
        )}

        <div className="inspector-body">
          <div className="inspector-title-row">
            <h2 className="inspector-title">
              {supportsAudioPreview && audioMeta?.title ? audioMeta.title : activePhoto.name}
            </h2>
            {supportsVisualThumbnails && activePhoto.frames && activePhoto.frames > 1 && (
              <span className="m3-tag">{activePhoto.frames}f</span>
            )}
          </div>

          {audioSubtitle && <div className="inspector-subtitle">{audioSubtitle}</div>}

          <div className="inspector-stats tabular">{inspectorStats}</div>

          {supportsAudioPreview && audioSrc && (
            <audio
              key={activePhoto.id}
              controls
              preload="metadata"
              src={audioSrc}
              className="inspector-audio-player"
              aria-label={`Preview ${activePhoto.name}`}
            />
          )}

          <dl className="inspector-meta">
            <div>
              <dt>Path</dt>
              <dd className="path-wrap" title={formatPath(activePhoto.path)}>
                {formatWrappablePath(activePhoto.path)}
              </dd>
            </div>
            <div className="meta-pair">
              <div>
                <dt>Created</dt>
                <dd>{formatDate(activePhoto.created)}</dd>
              </div>
              <div>
                <dt>Modified</dt>
                <dd>{formatDate(activePhoto.modified)}</dd>
              </div>
            </div>
          </dl>
        </div>
      </>
    );
  };

  return (
    <div className="view">
      <header className="view-header results-header">
        <div className="title-cluster">
          <h1 className="view-title">Results</h1>
          <span className="count-chip tabular">
            {groups.length} {groups.length === 1 ? "group" : "groups"}
          </span>
        </div>

        <div className="results-controls">
          <div className="m3-search">
            <SearchIcon className="search-glyph" />
            <input
              type="search"
              aria-label="Filter groups"
              placeholder="Filter"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="m3-icon-btn search-clear"
                aria-label="Clear filter"
                onClick={() => onSearchChange("")}
              >
                <CloseIcon className="icon-16" />
              </button>
            )}
          </div>

          <button
            type="button"
            className="m3-icon-btn has-border"
            aria-label="Undo selection"
            title="Undo"
            disabled={historyLength === 0}
            onClick={onUndo}
          >
            <UndoIcon className="icon-18" />
          </button>

          <M3Select
            ariaLabel="Sort groups"
            value={sort}
            onChange={onSortChange}
            options={[
              { value: 0, label: "Most copies" },
              { value: 1, label: "Largest file" },
              { value: 2, label: "Reclaimable" },
            ]}
          />

          {!compare && (
            <button
              type="button"
              className="m3-select-trigger keep-rule-trigger"
              aria-label="Keep rules"
              title="Edit keep rules"
              onClick={() => setRuleModalOpen(true)}
            >
              <TuneIcon className="btn-glyph" />
              <span className="m3-select-label">{formatKeepRuleSummary(rule)}</span>
            </button>
          )}
        </div>
      </header>

      <div className="results-split">
        <section className="results-list" aria-label="Duplicate groups">
          {groups.length === 0 && (
            <div className="empty-pane">
              <CheckIcon className="empty-glyph" />
              <h2>No duplicates</h2>
            </div>
          )}

          {groups.length > 0 && filtered.length === 0 && (
            <div className="empty-pane">
              <SearchIcon className="empty-glyph" />
              <h2>No matches</h2>
              <button
                type="button"
                className="m3-btn m3-btn-tonal"
                onClick={() => onSearchChange("")}
              >
                Clear filter
              </button>
            </div>
          )}

          {filtered.map((group, idx) => {
            const firstCat = resolveFileCategory(group[0].name, formatGroups);
            return (
              <article className="group-card" key={group[0].id}>
                <header className="group-head">
                  <div className="group-head-left">
                    {supportsVisualThumbnails ? (
                      <GroupThumb
                        photoId={group[0].id}
                        alt={group[0].name}
                        isWeb={isWeb}
                        onClick={() => {
                          onSelectPhoto(group[0]);
                          if (isCompact) setSheetOpen(true);
                        }}
                      />
                    ) : supportsAudioPreview ? (
                      <AudioGroupThumb
                        photoId={group[0].id}
                        alt={group[0].name}
                        isWeb={isWeb}
                        category={firstCat}
                        onClick={() => {
                          onSelectPhoto(group[0]);
                          if (isCompact) setSheetOpen(true);
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className={`group-thumb file-badge-thumb file-cat-${firstCat.categoryId}`}
                        aria-label={`Inspect ${group[0].name}`}
                        onClick={() => {
                          onSelectPhoto(group[0]);
                          if (isCompact) setSheetOpen(true);
                        }}
                      >
                        <CategoryGlyph categoryId={firstCat.categoryId} className="file-badge-glyph" />
                        <span className="file-badge-ext">{firstCat.extLabel}</span>
                      </button>
                    )}
                    <div className="group-title-stack">
                      <span className="group-title">
                        Group {idx + 1} · {group.length} copies
                      </span>
                      <span className="group-sub tabular">
                        {supportsVisualThumbnails && group[0].width > 0 && group[0].height > 0
                          ? `${group[0].width} × ${group[0].height}`
                          : `${formatBytes(group[0].size)} each`}
                      </span>
                    </div>
                  </div>
                  <span className="tabular">{formatBytes(groupBytes(group))}</span>
                </header>

                {group.map((item) => {
                  const isChecked = checked.has(item.id);
                  const isLastKeeper =
                    !isChecked && group.every((other) => other.id === item.id || checked.has(other.id));
                  const isActive = activePhoto?.id === item.id;
                  const display = splitPathDisplay(item.path);
                  const parentDisplay = display.parent || display.full;

                  return (
                    <div className={`item-row ${isActive ? "is-active" : ""}`} key={item.id}>
                      <input
                        type="checkbox"
                        className="m3-checkbox"
                        aria-label={`Mark ${item.name} for removal`}
                        disabled={item.protected || isLastKeeper}
                        checked={isChecked}
                        onChange={() => onSelectionChange(toggle(group, item, checked))}
                      />
                      <div className="item-main">
                        <button
                          type="button"
                          className="item-select"
                          onClick={() => {
                            onSelectPhoto(item);
                            if (isCompact) setSheetOpen(true);
                          }}
                        >
                          <span className="item-name">{item.name}</span>
                          <span className="item-path" title={display.full}>
                            {formatWrappablePath(parentDisplay)}
                          </span>
                        </button>
                        <div className="item-meta">
                          <span
                            className={`m3-tag ${
                              item.protected ? "is-locked" : isChecked ? "is-move" : "is-keep"
                            }`}
                          >
                            {item.protected ? "Library" : isChecked ? "Remove" : "Keep"}
                          </span>
                          <span className="item-size tabular">{formatBytes(item.size)}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </article>
            );
          })}
        </section>

        {!isCompact && activePhoto && (
          <aside className="inspector" aria-label="Selected file">
            <div className="inspector-scroll">{renderInspectorDetails()}</div>
            {supportsOpenFolder && (
              <div className="inspector-actions">
                <button
                  type="button"
                  className="m3-btn m3-btn-tonal full-w"
                  onClick={() => onOpenFolder(activePhoto.path)}
                >
                  <FolderOpenIcon className="btn-glyph" />
                  Open folder
                </button>
              </div>
            )}
          </aside>
        )}
      </div>

      {isCompact && sheetOpen && activePhoto && (
        <Modal
          ariaLabel={activePhoto.name}
          className="is-inspector-modal"
          onClose={() => setSheetOpen(false)}
        >
          <div className="inspector-modal-scroll">{renderInspectorDetails()}</div>
          <div className="inspector-modal-footer">
            {supportsOpenFolder && (
              <button
                type="button"
                className="m3-btn m3-btn-tonal"
                onClick={() => onOpenFolder(activePhoto.path)}
              >
                <FolderOpenIcon className="btn-glyph" />
                Open folder
              </button>
            )}
            <button
              type="button"
              className="m3-btn m3-btn-text"
              onClick={() => setSheetOpen(false)}
            >
              Close
            </button>
          </div>
        </Modal>
      )}

      {ruleModalOpen && (
        <KeepRuleModal
          value={rule}
          onClose={() => setRuleModalOpen(false)}
          onApply={(next) => {
            setRuleModalOpen(false);
            onRuleChange(next);
          }}
        />
      )}

      {checked.size > 0 && (
        <div className="fab-row split-bar">
          <span className="summary-text tabular">
            {checked.size} selected · {formatBytes(totalBytes)}
            {query ? " (all groups)" : ""}
          </span>
          {readOnly && onGetApp ? (
            <button type="button" className="m3-fab" onClick={onGetApp}>
              <ExternalLinkIcon className="btn-glyph" />
              Get the app to clean
            </button>
          ) : (
            <button type="button" className="m3-fab" onClick={onReviewChanges}>
              <TrashIcon className="btn-glyph" />
              Remove {checked.size}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
