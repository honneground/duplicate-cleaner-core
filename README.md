# duplicate-cleaner-core

Shared Rust backend, React/TypeScript Material 3 Expressive UI shell, and build/release scripts for the Duplicate Cleaner app family:

- [Duplicate Image Cleaner](https://github.com/honneground/duplicate-image-cleaner) — exact pixel deduplication across image formats
- [Duplicate File Cleaner](https://github.com/honneground/duplicate-file-cleaner) — fast exact-file deduplication for any file type
- [Duplicate Document Cleaner](https://github.com/honneground/duplicate-document-cleaner) — lossless canonical deduplication for PDF, Office, ODF, EPUB, and plain-text documents
- [Duplicate Music Cleaner](https://github.com/honneground/duplicate-music-cleaner) — exact decoded PCM deduplication across lossless and lossy audio formats with metadata and playback preview

## Layout

- `crates/cleaner-core`: Rust scanning, 3-stage exact-file hashing (size bucket, 4 KiB head/tail sample, streaming BLAKE3), safe cleanup, portable self-installer, Ed25519-verified updater, `dcmedia` range-streaming audio preview protocol, and shared Tauri runtime.
- `ui/src`: Parameterized React 19 + TypeScript + Material 3 Expressive UI shell, Web/PWA engine, audio inspector/player, and Android bridge supporting `media_images`, `media_audio`, and `saf` storage modes.
- `scripts`: Shared `sign-release.mjs` (Ed25519 release signing) and `configure-android.mjs` (Android manifest, insets, theme, updater, and storage bridges).

Consumer apps mount this repository as a `core/` Git submodule pinned to a release tag.

## License

Copyright (C) 2026 honneground

This project is licensed under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0-only`).
