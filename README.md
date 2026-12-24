# duplicate-cleaner-core

Shared Rust backend, React/TypeScript Material 3 Expressive UI shell, and build/release scripts for the Duplicate Cleaner app family:

- [Duplicate Image Cleaner](https://github.com/honneground/duplicate-image-cleaner) — exact pixel deduplication across image formats
- [Duplicate File Cleaner](https://github.com/honneground/duplicate-file-cleaner) — fast exact-file deduplication for any file type

## Layout

- `crates/cleaner-core`: Rust scanning, 3-stage exact-file hashing (size bucket, 4 KiB head/tail sample, streaming BLAKE3), safe cleanup, portable self-installer, Ed25519-verified updater, and shared Tauri runtime.
- `ui/src`: Parameterized React 19 + TypeScript + Material 3 Expressive UI shell, Web/PWA engine, and Android bridge supporting both `media_images` and `saf` storage modes.
- `scripts`: Shared `sign-release.mjs` (Ed25519 release signing) and `configure-android.mjs` (Android manifest, insets, theme, updater, and storage bridges).

Consumer apps mount this repository as a `core/` Git submodule pinned to a release tag.
